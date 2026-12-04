import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { graftGhostStream } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { sha256Hex } from '../src/hash/sha256.js';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
} from '../src/isobmff/index.js';
import { applyCandidatePatch } from '../src/patch.js';
import type { PatchError, PatchResult } from '../src/patch.js';
import { analyzeF1Hole, buildF1Recipe } from '../src/presets/f1.js';
import { buildF2CounterExampleRecipe, buildF2Recipe } from '../src/presets/f2.js';
import { analyzeAvDelta, buildF3Recipe } from '../src/presets/f3.js';
import { analyzeBounds, buildF4PresetRecipe } from '../src/presets/f4.js';
import { buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe } from '../src/presets/f5.js';
import type { TimelineRecipe } from '../src/recipe/index.js';
import type { Rational } from '../src/timeline/rational.js';
import { getDonorFixture, loadDonorFixtures } from './helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;
const R = (num: bigint, den = 1n): Rational => ({ num, den });
type Fault = TimelineRecipe['faultExperiment'];

function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const out = graftGhostStream(recipe, donorTemplate(recipe.donorId));
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out)}`);
  return out;
}

function patch(out: GhostStreamOutput, fault: Fault, target = {}): PatchResult {
  const r = applyCandidatePatch(out, fault, target);
  if ('kind' in r) throw new Error(`patch failed: ${JSON.stringify(r)}`);
  return r;
}

function patchError(out: GhostStreamOutput, fault: Fault, target = {}): PatchError {
  const r = applyCandidatePatch(out, fault, target);
  if (!('kind' in r)) throw new Error('expected a PatchError');
  return r;
}

function parsedSegment(out: GhostStreamOutput, k: number) {
  const init = parseInitSegment(out.initSegment);
  if (isParseError(init)) throw new Error('init parse failed');
  const seg = parseMediaSegment(out.mediaSegments[k]!, init);
  if (isParseError(seg)) throw new Error('segment parse failed');
  return seg;
}

/** `mdat` payload SHA-256 per segment read back from the bytes, compared with the donor manifest. */
function expectMdatMatchesDonor(out: GhostStreamOutput): void {
  const entry = manifest.donors[out.donorId]!;
  out.mediaSegments.forEach((bytes, k) => {
    if (bytes === null) return;
    const payloads = extractMdatPayloads(parsedSegment(out, k), bytes);
    expect(payloads).toHaveLength(1);
    expect(sha256Hex(payloads[0]!)).toBe(entry.segments[k]!.mdatSha256);
  });
}

function expectSameBytes(a: GhostStreamOutput, b: GhostStreamOutput, segments: number[]): void {
  for (const k of segments) expect(Array.from(b.mediaSegments[k]!)).toEqual(Array.from(a.mediaSegments[k]!));
  expect(Array.from(b.initSegment)).toEqual(Array.from(a.initSegment));
}

const lines = (text: string): string[] => text.split('\n');

describe('F1 and F5 patch: one #EXT-X-DISCONTINUITY before the target segment', () => {
  it('F1 inserts exactly one #EXT-X-DISCONTINUITY before segment index 1 and changes nothing else', () => {
    const broken = graft(buildF1Recipe());
    const snapshot = { text: broken.playlistText, recipe: structuredClone(broken.recipe) };
    const { output, diff } = patch(broken, 'F1', { segmentIndex: 1 });

    expect(diff).toEqual({ field: 'segments[1].discontinuity', before: false, after: true });
    const beforeLines = lines(broken.playlistText);
    const afterLines = lines(output.playlistText);
    expect(afterLines).toHaveLength(beforeLines.length + 1);
    const at = afterLines.indexOf('#EXT-X-DISCONTINUITY');
    expect(afterLines.filter((l) => l === '#EXT-X-DISCONTINUITY')).toHaveLength(1);
    expect(afterLines[at + 1]).toMatch(/^#EXTINF:/);
    expect(afterLines[at + 2]).toBe('s2.m4s');
    expect([...afterLines.slice(0, at), ...afterLines.slice(at + 1)]).toEqual(beforeLines);

    expect(output.playlist.segments.map((s) => s.discontinuity)).toEqual([false, true, false, false]);
    expect(output.recipe.segments.map((s) => s.discontinuity)).toEqual([false, true, false, false]);
    expect(output.recipe.tracks).toEqual(broken.recipe.tracks);
    expect(output.trackTimings).toEqual(broken.trackTimings);
    expect(output.baseShift).toEqual(broken.baseShift);
    expectSameBytes(broken, output, [0, 1, 2, 3]);
    expectMdatMatchesDonor(output);

    // The input is not mutated, and a regraft of the patched recipe reproduces the patched playlist.
    expect(broken.playlistText).toBe(snapshot.text);
    expect(broken.recipe).toEqual(snapshot.recipe);
    expect(graft(output.recipe).playlistText).toBe(output.playlistText);
  });

  it('defaults to segment index 1 and leaves the timeline hole alone (only the tag changes)', () => {
    const { output, diff } = patch(graft(buildF1Recipe()), 'F1');
    expect(diff.field).toBe('segments[1].discontinuity');
    expect(analyzeF1Hole(output)?.segmentIndex).toBe(1);
  });

  it('is idempotent: patching a patched output returns the input unchanged', () => {
    const first = patch(graft(buildF1Recipe()), 'F1', { segmentIndex: 1 });
    const second = patch(first.output, 'F1', { segmentIndex: 1 });
    expect(second.output).toBe(first.output);
    expect(second.diff.before).toBe(second.diff.after);
    expect(second.diff.field).toBe(first.diff.field);
  });

  it('F5 absorbed-jump and boundary outputs take the same single insertion', () => {
    for (const recipe of [buildF5AbsorbedJumpRecipe(), buildF5BoundaryRecipe()]) {
      const broken = graft(recipe);
      const { output, diff } = patch(broken, 'F5', { segmentIndex: 1 });
      expect(diff).toEqual({ field: 'segments[1].discontinuity', before: false, after: true });
      expect(output.playlistText.match(/#EXT-X-DISCONTINUITY/g)).toHaveLength(1);
      expect(lines(output.playlistText)).toHaveLength(lines(broken.playlistText).length + 1);
      expect(output.trackTimings).toEqual(broken.trackTimings);
      expectSameBytes(broken, output, [0, 1, 2, 3]);
      expectMdatMatchesDonor(output);
      expect(patch(output, 'F5', { segmentIndex: 1 }).output).toBe(output);
    }
  });
});

describe('F2 patch: remove the one #EXT-X-GAP', () => {
  it('removes the gap tag of the targeted segment and keeps the file and every other segment', () => {
    const broken = graft(buildF2Recipe(2));
    expect(broken.playlistText.match(/#EXT-X-GAP/g)).toHaveLength(1);
    const { output, diff } = patch(broken, 'F2', { segmentIndex: 2 });

    expect(diff).toEqual({ field: 'segments[2].gap', before: true, after: false });
    const beforeLines = lines(broken.playlistText);
    const gapAt = beforeLines.indexOf('#EXT-X-GAP');
    expect(lines(output.playlistText)).toEqual([...beforeLines.slice(0, gapAt), ...beforeLines.slice(gapAt + 1)]);
    expect(output.mediaSegments.every((b) => b !== null)).toBe(true);
    expect(output.recipe.segments.every((s) => !s.gap)).toBe(true);
    expectSameBytes(broken, output, [0, 1, 2, 3]);
    expectMdatMatchesDonor(output);
    expect(graft(output.recipe).playlistText).toBe(output.playlistText);
  });

  it('defaults to the first gap-tagged segment and is idempotent', () => {
    const first = patch(graft(buildF2Recipe(1)), 'F2');
    expect(first.diff.field).toBe('segments[1].gap');
    expect(patch(first.output, 'F2', { segmentIndex: 1 }).output).toBe(first.output);
  });

  it('names the missing tag when no segment has one; the missing-segment counter-example has none to remove', () => {
    const counter = graft(buildF2CounterExampleRecipe(1));
    expect(counter.mediaSegments[1]).toBeNull();
    expect(patchError(counter, 'F2')).toMatchObject({ kind: 'PatchError', target: '#EXT-X-GAP tag' });
    const same = patch(counter, 'F2', { segmentIndex: 1 });
    expect(same.output).toBe(counter);
    expect(same.output.mediaSegments[1]).toBeNull();
  });
});

describe('F4 patch: correct one EXTINF to the media duration', () => {
  it('sets the divergent EXTINF to the media duration and closes the bounds divergence', () => {
    const broken = graft(buildF4PresetRecipe());
    const before = analyzeBounds(broken);
    expect(before.playlistBounds).not.toEqual(before.mediaBounds);

    const { output, diff } = patch(broken, 'F4');
    expect(diff).toEqual({ field: 'segments[1].extinf', before: R(2n), after: R(3n) });
    expect(output.playlist.segments.map((s) => s.extinf)).toEqual([R(2n), R(3n), R(2n), R(2n)]);
    expect(output.recipe.segments.map((s) => s.extinf)).toEqual([R(2n), R(3n), R(2n), R(2n)]);
    const after = analyzeBounds(output);
    expect(after.playlistBounds).toEqual(after.mediaBounds);

    // Besides the EXTINF line, only the derived TARGETDURATION header follows it (3 s > the old 2 s).
    const a = lines(broken.playlistText);
    const b = lines(output.playlistText);
    expect(b).toHaveLength(a.length);
    expect(b.flatMap((l, i) => (a[i] === l ? [] : [[a[i], l]]))).toEqual([
      ['#EXT-X-TARGETDURATION:2', '#EXT-X-TARGETDURATION:3'],
      ['#EXTINF:2.000,', '#EXTINF:3.000,'],
    ]);
    expect(graft(output.recipe).playlistText).toBe(output.playlistText);
    expect(output.trackTimings).toEqual(broken.trackTimings);
    expectSameBytes(broken, output, [0, 1, 2, 3]);
    expectMdatMatchesDonor(output);
  });

  it('is idempotent for an explicit target and names EXTINF when nothing diverges and no target is given', () => {
    const first = patch(graft(buildF4PresetRecipe()), 'F4', { segmentIndex: 1 });
    const second = patch(first.output, 'F4', { segmentIndex: 1 });
    expect(second.output).toBe(first.output);
    expect(second.diff.before).toEqual(second.diff.after);
    expect(patchError(first.output, 'F4')).toMatchObject({ kind: 'PatchError', target: 'EXTINF' });
  });
});

describe('F3 patch: align the audio track so AV_Delta is 0', () => {
  const trafOf = (out: GhostStreamOutput, k: number, trackId: number) =>
    parsedSegment(out, k).moofs[0]!.trafs.find((t) => t.trackId === trackId)!;

  /** Audio samples without the `tfdt`-derived decode/presentation times. */
  const samplesOf = (out: GhostStreamOutput, k: number) =>
    trafOf(out, k, 2).truns.flatMap((r) => r.samples.map((s) => [s.duration, s.size, s.flags, s.mdatByteRange]));

  const cases: Array<[string, Rational, Rational]> = [
    ['positive offset and drift', R(1n, 20n), R(1n, 100n)],
    ['negative offset (non-zero baseShift)', R(-1n, 4n), R(1n, 100n)],
    ['negative drift', R(0n), R(-2n)],
    ['offset and drift between audio ticks', R(-1n, 3n), R(1n, 7n)],
  ];

  for (const [name, offset, drift] of cases) {
    it(`${name}: AV_Delta is 0 after the patch, video, mdat and baseShift unchanged`, () => {
      const broken = graft(buildF3Recipe(offset, drift));
      expect(analyzeAvDelta(broken).some((d) => d.num !== 0n)).toBe(true);
      const { output, diff } = patch(broken, 'F3');

      expect(diff).toEqual({
        field: 'f3.offset/drift',
        before: { offset, drift },
        after: { offset: R(0n), drift: R(0n) },
      });
      expect(analyzeAvDelta(output)).toEqual([R(0n), R(0n), R(0n), R(0n)]);

      // Video: same timing and byte-identical trafs. baseShift: the very same object, recipe value unchanged.
      expect(output.trackTimings[0]).toEqual(broken.trackTimings[0]);
      expect(output.baseShift).toBe(broken.baseShift);
      expect(output.recipe.baseShift).toEqual(broken.recipe.baseShift);
      expect(output.recipe.tracks).toEqual(broken.recipe.tracks);
      for (let k = 0; k < 4; k++) {
        expect(trafOf(output, k, 1)).toEqual(trafOf(broken, k, 1));
        expect(samplesOf(output, k)).toEqual(samplesOf(broken, k));
        expect(trafOf(output, k, 2).tfdt.baseMediaDecodeTime).toBe(output.trackTimings[1]!.tfdtTicks[k]);
      }
      expectMdatMatchesDonor(output);
      expect(output.playlistText).toBe(broken.playlistText);
      expect(Array.from(output.initSegment)).toEqual(Array.from(broken.initSegment));

      // The recipe stays truthful: grafting it reproduces every patched byte.
      const regrafted = graft(output.recipe);
      expectSameBytes(regrafted, output, [0, 1, 2, 3]);
      expect(output.trackTimings).toEqual(regrafted.trackTimings);
    });
  }

  it('is idempotent and leaves an already aligned output unchanged', () => {
    const first = patch(graft(buildF3Recipe(R(-1n, 4n), R(1n, 100n))), 'F3', { trackId: 2 });
    expect(patch(first.output, 'F3').output).toBe(first.output);
    const aligned = graft(buildF3Recipe(R(0n), R(0n)));
    expect(patch(aligned, 'F3').output).toBe(aligned);
  });

  it('only rewrites segments whose audio tfdt changes', () => {
    // offset 0 + drift: segment 0 already has AV_Delta 0 and keeps its exact bytes.
    const broken = graft(buildF3Recipe(R(0n), R(1n, 100n)));
    const { output } = patch(broken, 'F3');
    expect(output.mediaSegments[0]).toBe(broken.mediaSegments[0]);
    expect(output.mediaSegments[1]).not.toBe(broken.mediaSegments[1]);
  });
});

describe('PatchError names the target (Requirement 13.5)', () => {
  it('a nonexistent segment index', () => {
    const f1 = graft(buildF1Recipe());
    for (const segmentIndex of [4, 9, -1, 1.5, Number.NaN]) {
      expect(patchError(f1, 'F1', { segmentIndex })).toMatchObject({
        kind: 'PatchError',
        target: `segment ${segmentIndex}`,
      });
    }
    expect(patchError(graft(buildF2Recipe(1)), 'F2', { segmentIndex: 7 }).target).toBe('segment 7');
    expect(patchError(graft(buildF4PresetRecipe()), 'F4', { segmentIndex: 4 }).target).toBe('segment 4');
    expect(patchError(graft(buildF5BoundaryRecipe()), 'F5', { segmentIndex: 12 }).target).toBe('segment 12');
    expect(patchError(graft(buildF3Recipe(R(1n, 10n), R(0n))), 'F3', { segmentIndex: 5 }).target).toBe('segment 5');
  });

  it('a nonexistent track, for every experiment', () => {
    const outs: Array<[Fault, GhostStreamOutput]> = [
      ['F1', graft(buildF1Recipe())],
      ['F2', graft(buildF2Recipe(1))],
      ['F3', graft(buildF3Recipe(R(1n, 10n), R(0n)))],
      ['F4', graft(buildF4PresetRecipe())],
      ['F5', graft(buildF5BoundaryRecipe())],
    ];
    for (const [fault, out] of outs) {
      expect(patchError(out, fault, { trackId: 9 })).toMatchObject({ kind: 'PatchError', target: 'track 9' });
    }
  });

  it('F3 refuses the video track and a single segment, and F3 on a non-F3 output names the experiment', () => {
    const f3 = graft(buildF3Recipe(R(1n, 10n), R(1n, 100n)));
    expect(patchError(f3, 'F3', { trackId: 1 }).target).toBe('track 1');
    expect(patchError(f3, 'F3', { segmentIndex: 1 }).target).toBe('segment 1');
    expect(patchError(graft(buildF1Recipe()), 'F3').target).toBe('fault experiment F3');
    expect(patchError(graft(buildF1Recipe()), 'F2').target).toBe('fault experiment F2');
  });

  it('F3 fails on a baseShift that is too small for the patched timeline rather than changing it', () => {
    const out = graft(buildF3Recipe(R(0n), R(0n)));
    // Pretend a recipe whose recorded baseShift is below the zero-skew minimum.
    const broken: GhostStreamOutput = {
      ...out,
      recipe: { ...out.recipe, f3: { offset: R(0n), drift: R(1n, 100n) } },
      baseShift: { ...out.baseShift, seconds: R(-1n, 6000n) },
    };
    expect(patchError(broken, 'F3').target).toBe('baseShift');
  });
});

describe('every patch keeps mdat bytes and non-target segments byte-identical', () => {
  it('holds for all five experiments', () => {
    const cases: Array<[Fault, TimelineRecipe, number[]]> = [
      ['F1', buildF1Recipe(), [0, 2, 3]],
      ['F2', buildF2Recipe(1), [0, 2, 3]],
      ['F3', buildF3Recipe(R(-1n, 4n), R(1n, 100n)), []],
      ['F4', buildF4PresetRecipe(), [0, 1, 2, 3]],
      ['F5', buildF5AbsorbedJumpRecipe(), [0, 2, 3]],
    ];
    for (const [fault, recipe, same] of cases) {
      const broken = graft(recipe);
      const { output } = patch(broken, fault);
      expectMdatMatchesDonor(output);
      expectSameBytes(broken, output, same);
    }
  });
});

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
import { F3_EVIDENCE_LAYER, analyzeAvDelta, buildF3Recipe } from '../../src/presets/f3.js';
import { extractRecipe, normalizeRecipe } from '../../src/recipe/index.js';
import type { ParsedCustomerStream, TimelineRecipe } from '../../src/recipe/index.js';
import { fromTicks, subtract } from '../../src/timeline/rational.js';
import type { Rational } from '../../src/timeline/rational.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;
const R = (num: bigint, den = 1n): Rational => ({ num, den });

function donorTemplate(): DonorTemplate {
  const asset = getDonorFixture('donor-av-beat');
  const t = loadDonorTemplate(manifest, 'donor-av-beat', asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const out = graftGhostStream(recipe, donorTemplate());
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out)}`);
  return out;
}

function parsed(out: GhostStreamOutput, index: number) {
  const init = parseInitSegment(out.initSegment);
  if (isParseError(init)) throw new Error('init parse failed');
  const seg = parseMediaSegment(out.mediaSegments[index]!, init);
  if (isParseError(seg)) throw new Error('segment parse failed');
  return seg;
}

/** `tfdt` of `trackId` read back from the serialized segment bytes. */
function tfdts(out: GhostStreamOutput, trackId: number): bigint[] {
  return out.mediaSegments.map(
    (_, i) => parsed(out, i).moofs[0]!.trafs.find((t) => t.trackId === trackId)!.tfdt.baseMediaDecodeTime,
  );
}

const DONOR_VIDEO = [0n, 174720n, 347520n, 520320n];
const DONOR_AUDIO = [0n, 93184n, 185344n, 277504n];

/** `offset + drift * k` as an exact rational. */
function expectedDelta(offset: Rational, drift: Rational, k: number): Rational {
  const den = offset.den * drift.den;
  const num = offset.num * drift.den + drift.num * offset.den * BigInt(k);
  const g = (a: bigint, b: bigint): bigint => (b === 0n ? (a < 0n ? -a : a) : g(b, a % b));
  const d = g(num, den) || 1n;
  return { num: num / d, den: den / d };
}

const expectedDeltas = (offset: Rational, drift: Rational): Rational[] =>
  [0, 1, 2, 3].map((k) => expectedDelta(offset, drift, k));

describe('buildF3Recipe', () => {
  it('builds a normalized F3 recipe on donor-av-beat with the donor timing as baseline', () => {
    const recipe = buildF3Recipe(R(10n, 480n), R(-3n, 6n));
    expect(normalizeRecipe(recipe)).toEqual(recipe);
    expect(recipe.faultExperiment).toBe('F3');
    expect(recipe.donorId).toBe('donor-av-beat');
    expect(recipe.f3).toEqual({ offset: R(1n, 48n), drift: R(-1n, 2n) });
    expect(recipe.tracks.map((t) => [t.trackId, t.timescale])).toEqual([
      [1, 90000],
      [2, 48000],
    ]);
    expect(recipe.tracks[0]!.tickBoundaries).toEqual(DONOR_VIDEO);
    // The skew is not baked into the audio ticks; the Grafter applies it from `f3`.
    expect(recipe.tracks[1]!.tickBoundaries).toEqual(DONOR_AUDIO);
  });

  it('records baseShift 0 when no tfdt would be negative', () => {
    expect(buildF3Recipe(R(1n, 20n), R(1n, 100n)).baseShift).toEqual(R(0n));
    expect(buildF3Recipe(R(0n), R(0n)).baseShift).toEqual(R(0n));
  });

  it('records the smallest joint baseShift for a negative offset', () => {
    // Audio is 1/4 s early: 12000 ticks at 48000; gcd(90000, 48000) = 6000 so the step is 1/6000 s.
    expect(buildF3Recipe(R(-1n, 4n), R(0n)).baseShift).toEqual(R(1n, 4n));
    // Drift -2 s per segment: audio at k = 3 is 277504 - 288000 = -10496 ticks, i.e. 1312 steps of 1/6000 s.
    expect(buildF3Recipe(R(0n), R(-2n)).baseShift).toEqual(R(82n, 375n));
    // A small negative drift stays above the origin, so no baseShift is needed.
    expect(buildF3Recipe(R(1n, 10n), R(-1n, 100n)).baseShift).toEqual(R(0n));
    expect(buildF3Recipe(R(0n), R(-1n, 100n)).baseShift).toEqual(R(0n));
  });
});

describe('F3 graft and analyzeAvDelta', () => {
  it('with offset 0 and drift 0 reproduces the donor timing and reports AV_Delta 0', () => {
    const out = graft(buildF3Recipe(R(0n), R(0n)));
    expect(tfdts(out, 1)).toEqual(DONOR_VIDEO);
    expect(tfdts(out, 2)).toEqual(DONOR_AUDIO);
    expect(analyzeAvDelta(out)).toEqual([R(0n), R(0n), R(0n), R(0n)]);
    expect(F3_EVIDENCE_LAYER).toBe('structural');
  });

  it('shifts only audio by offset + drift x k and reports that AV_Delta (positive values)', () => {
    const offset = R(1n, 20n); // 2400 ticks at 48000
    const drift = R(1n, 100n); // 480 ticks at 48000 per segment
    const out = graft(buildF3Recipe(offset, drift));
    expect(out.baseShift.seconds).toEqual(R(0n));
    expect(tfdts(out, 1)).toEqual(DONOR_VIDEO);
    expect(tfdts(out, 2)).toEqual(DONOR_AUDIO.map((t, k) => t + 2400n + 480n * BigInt(k)));
    expect(analyzeAvDelta(out)).toEqual(expectedDeltas(offset, drift));
  });

  it('negative offset: baseShift > 0, every tfdt >= 0, AV_Delta unchanged', () => {
    const offset = R(-1n, 4n);
    const drift = R(1n, 100n);
    const recipe = buildF3Recipe(offset, drift);
    expect(recipe.baseShift).toEqual(R(1n, 4n));
    const out = graft(recipe);
    expect(out.baseShift.seconds).toEqual(R(1n, 4n));
    // One joint shift: 22500 ticks at 90000 and 12000 ticks at 48000.
    expect(out.baseShift.perTrackTicks).toEqual({ 1: 22500n, 2: 12000n });
    expect(tfdts(out, 1)).toEqual(DONOR_VIDEO.map((t) => t + 22500n));
    // Skew -12000 + 480k ticks plus the 12000-tick baseShift.
    expect(tfdts(out, 2)).toEqual(DONOR_AUDIO.map((t, k) => t + 480n * BigInt(k)));
    for (const v of [...tfdts(out, 1), ...tfdts(out, 2)]) expect(v >= 0n).toBe(true);
    expect(analyzeAvDelta(out)).toEqual(expectedDeltas(offset, drift));
    // The delta read straight from the written ticks matches too (these values sit on the audio tick grid).
    const v = tfdts(out, 1);
    const a = tfdts(out, 2);
    expect(a.map((t, k) => subtract(fromTicks(t, 48000n), fromTicks(v[k]!, 90000n)))).toEqual(
      expectedDeltas(offset, drift),
    );
  });

  it('negative drift: the lowest audio point sets baseShift and AV_Delta is -2k', () => {
    const offset = R(0n);
    const drift = R(-2n);
    const out = graft(buildF3Recipe(offset, drift));
    expect(out.baseShift.seconds).toEqual(R(82n, 375n));
    expect(out.baseShift.perTrackTicks).toEqual({ 1: 19680n, 2: 10496n });
    // Audio at k = 3 is 10496 ticks below the origin, which the baseShift cancels exactly.
    expect(tfdts(out, 2)[3]).toBe(0n);
    expect(tfdts(out, 1)).toEqual(DONOR_VIDEO.map((t) => t + 19680n));
    expect(analyzeAvDelta(out)).toEqual(expectedDeltas(offset, drift));
  });

  it('reports the exact AV_Delta for offsets that fall between audio ticks', () => {
    const offset = R(-1n, 3n);
    const drift = R(1n, 7n);
    const out = graft(buildF3Recipe(offset, drift));
    // baseShift is a whole multiple of 1/gcd(90000, 48000) = 1/6000 s.
    expect((out.baseShift.seconds.num * 6000n) % out.baseShift.seconds.den).toBe(0n);
    expect(out.baseShift.seconds.num > 0n).toBe(true);
    expect(analyzeAvDelta(out)).toEqual(expectedDeltas(offset, drift));
    // The quantization is recorded, and baseShift added none of it.
    expect(out.trackTimings[1]!.quantizationErrors.some((e) => e.num !== 0n)).toBe(true);
  });

  it('copies donor mdat bytes unchanged for positive and negative skews', () => {
    const entry = manifest.donors['donor-av-beat']!;
    for (const recipe of [
      buildF3Recipe(R(1n, 20n), R(1n, 100n)),
      buildF3Recipe(R(-1n, 4n), R(-1n, 50n)),
    ]) {
      const out = graft(recipe);
      out.mediaSegments.forEach((bytes, i) => {
        const payloads = extractMdatPayloads(parsed(out, i), bytes!);
        expect(payloads).toHaveLength(1);
        expect(sha256Hex(payloads[0]!)).toBe(entry.segments[i]!.mdatSha256);
      });
    }
  });

  it('is byte-deterministic', () => {
    const recipe = buildF3Recipe(R(-1n, 4n), R(1n, 100n));
    const a = graft(recipe);
    const b = graft(buildF3Recipe(R(-1n, 4n), R(1n, 100n)));
    expect(b.playlistText).toBe(a.playlistText);
    expect(Array.from(b.initSegment)).toEqual(Array.from(a.initSegment));
    b.mediaSegments.forEach((bytes, i) => {
      expect(Array.from(bytes!)).toEqual(Array.from(a.mediaSegments[i]!));
    });
  });

  it('returns BaseShiftTooSmallError naming the minimum for an undersized or misaligned baseShift', () => {
    const recipe = buildF3Recipe(R(-1n, 4n), R(0n));
    const donor = donorTemplate();
    expect(graftGhostStream({ ...recipe, baseShift: R(0n) }, donor)).toEqual({
      kind: 'BaseShiftTooSmallError',
      requiredMinimum: R(1n, 4n),
      reason: 'below-minimum',
      granularity: R(1n, 6000n),
    });
    expect(graftGhostStream({ ...recipe, baseShift: R(1n, 7n) }, donor)).toMatchObject({
      kind: 'BaseShiftTooSmallError',
      requiredMinimum: R(1n, 4n),
      reason: 'not-a-multiple',
    });
    // A larger multiple is accepted and leaves AV_Delta unchanged.
    const bigger = graft({ ...recipe, baseShift: R(1n, 2n) });
    expect(analyzeAvDelta(bigger)).toEqual(expectedDeltas(R(-1n, 4n), R(0n)));
  });

  it('rejects an F3 recipe on any donor other than donor-av-beat', () => {
    const recipe = { ...buildF3Recipe(R(0n), R(0n)), donorId: 'donor-video-2s' };
    expect(graftGhostStream(recipe, donorTemplate())).toEqual({
      kind: 'WrongDonorForFaultError',
      donorId: 'donor-video-2s',
      faultExperiment: 'F3',
    });
  });

  it('analyzeAvDelta returns [] for an output without both tracks', () => {
    const out = graft(buildF3Recipe(R(0n), R(0n)));
    expect(analyzeAvDelta({ ...out, trackTimings: out.trackTimings.slice(0, 1) })).toEqual([]);
  });
});

describe('extractRecipe and graftGhostStream agree on F3', () => {
  // Customer stream: video and audio start 1 s in; AV_Delta_k = -1/20 + k/100 s (audio leads, then drifts later).
  const stream = (): ParsedCustomerStream => ({
    tracks: [
      { trackId: 1, timescale: 90000 },
      { trackId: 2, timescale: 48000 },
    ],
    segments: [0n, 1n, 2n, 3n].map((k) => ({
      extinf: R(48n, 25n),
      discontinuity: false,
      gap: false,
      tracks: [
        { trackId: 1, tfdt: 90000n + 172800n * k, sampleDurationTotal: 172800n },
        { trackId: 2, tfdt: 48000n + 92160n * k - 2400n + 480n * k, sampleDurationTotal: 92160n },
      ],
    })),
  });

  it('the extracted recipe grafts without BaseShiftTooSmallError and keeps the extracted AV_Delta', () => {
    const recipe = extractRecipe(stream(), 'F3');
    if (isTypedError(recipe)) throw new Error(`extract failed: ${JSON.stringify(recipe)}`);
    expect(recipe.f3).toEqual({ offset: R(-1n, 20n), drift: R(1n, 100n) });
    expect(recipe.baseShift).toEqual(R(1n, 20n));
    // The audio baseline holds no skew.
    expect(recipe.tracks[1]!.tickBoundaries).toEqual([48000n, 140160n, 232320n, 324480n]);

    const out = graft(recipe);
    expect(out.baseShift.requiredMinimum).toEqual(R(1n, 20n));
    expect(analyzeAvDelta(out)).toEqual(expectedDeltas(R(-1n, 20n), R(1n, 100n)));
    for (const v of [...tfdts(out, 1), ...tfdts(out, 2)]) expect(v >= 0n).toBe(true);
    // Audio keeps its customer position relative to video: tfdt(a) - 2400 + shift.
    expect(tfdts(out, 2)[0]).toBe(0n);
  });
});

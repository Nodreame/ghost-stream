import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  canonicalRecipeJson,
  normalizeRecipe,
  type RecipeError,
  type TimelineRecipe,
} from '../../src/recipe/index.js';

const baseRecipe = (): TimelineRecipe => ({
  schemaVersion: 1,
  recipeVersion: '1.0.0',
  faultExperiment: 'F1',
  donorId: 'donor-video-2s',
  baseShift: { num: 0n, den: 1n },
  tracks: [{ trackId: 1, timescale: 90000, tickBoundaries: [0n, 292500n, 472500n, 652500n] }],
  segments: [
    { extinf: { num: 2n, den: 1n }, sampleDurationTotal: 180000n, discontinuity: false, gap: false },
    { extinf: { num: 2n, den: 1n }, sampleDurationTotal: 180000n, discontinuity: false, gap: false },
  ],
});

const expectError = (v: unknown): RecipeError => {
  expect(v).toMatchObject({ kind: 'RecipeError' });
  return v as RecipeError;
};

describe('normalizeRecipe (task 6.1)', () => {
  it('accepts a valid recipe', () => {
    expect(normalizeRecipe(baseRecipe())).toEqual(baseRecipe());
  });

  it('rejects an unknown top-level field by name', () => {
    const err = expectError(normalizeRecipe({ ...baseRecipe(), customerUrl: 'https://cdn.example/a' }));
    expect(err.field).toBe('customerUrl');
    expect(err.message).toContain('customerUrl');
  });

  it('rejects unknown nested fields with their path', () => {
    const r = baseRecipe();
    const bad = { ...r, segments: [{ ...r.segments[0], filename: 'secret.m4s' }] };
    expect(expectError(normalizeRecipe(bad)).field).toBe('segments[0].filename');

    const badTrack = { ...r, tracks: [{ ...r.tracks[0], udta: 'x' }] };
    expect(expectError(normalizeRecipe(badTrack)).field).toBe('tracks[0].udta');
  });

  it('rejects an unknown major schemaVersion and names it', () => {
    const err = expectError(normalizeRecipe({ ...baseRecipe(), schemaVersion: 2 }));
    expect(err.field).toBe('schemaVersion');
    expect(err.message).toContain('2');
  });

  it('rejects a missing schemaVersion and non-object input', () => {
    const { schemaVersion: _omit, ...rest } = baseRecipe();
    expect(expectError(normalizeRecipe(rest)).field).toBe('schemaVersion');
    expect(expectError(normalizeRecipe(null)).field).toBe('(root)');
    expect(expectError(normalizeRecipe([])).field).toBe('(root)');
  });

  it('reduces every rational to lowest terms with a positive denominator', () => {
    const r = baseRecipe();
    const out = normalizeRecipe({
      ...r,
      baseShift: { num: 0n, den: 7n },
      segments: [{ ...r.segments[0], extinf: { num: -4n, den: -2n } }],
    }) as TimelineRecipe;
    expect(out.baseShift).toEqual({ num: 0n, den: 1n });
    expect(out.segments[0]?.extinf).toEqual({ num: 2n, den: 1n });
  });

  it('reduces F3 rationals and rejects f3 on non-F3 recipes', () => {
    const f3 = { offset: { num: 10n, den: 480n }, drift: { num: -3n, den: 6n } };
    const out = normalizeRecipe({ ...baseRecipe(), faultExperiment: 'F3', f3 }) as TimelineRecipe;
    expect(out.f3).toEqual({ offset: { num: 1n, den: 48n }, drift: { num: -1n, den: 2n } });
    expect(expectError(normalizeRecipe({ ...baseRecipe(), f3 })).field).toBe('f3');
  });

  it('rejects zero denominators and negative baseShift', () => {
    const r = baseRecipe();
    expect(expectError(normalizeRecipe({ ...r, baseShift: { num: 1n, den: 0n } })).field).toBe('baseShift.den');
    expect(expectError(normalizeRecipe({ ...r, baseShift: { num: -1n, den: 1n } })).field).toBe('baseShift');
  });

  it('rejects ticks outside the uint64 range', () => {
    const r = baseRecipe();
    const bad = { ...r, tracks: [{ ...r.tracks[0], tickBoundaries: [0n, 1n << 64n] }] };
    expect(expectError(normalizeRecipe(bad)).field).toBe('tracks[0].tickBoundaries[1]');
  });

  it('accepts the JSON-parsed form (BigInt as decimal strings)', () => {
    const r = baseRecipe();
    expect(normalizeRecipe(JSON.parse(canonicalRecipeJson(r)))).toEqual(r);
  });

  it('is idempotent', () => {
    const r = baseRecipe();
    const messy = {
      ...r,
      baseShift: { num: 6n, den: 4n },
      segments: [{ ...r.segments[0], extinf: { num: 40n, den: 20n } }],
    };
    const once = normalizeRecipe(messy) as TimelineRecipe;
    expect(normalizeRecipe(once)).toEqual(once);
  });
});

describe('canonicalRecipeJson (task 6.1)', () => {
  it('emits keys in schema order with BigInt as decimal strings', () => {
    const json = canonicalRecipeJson(baseRecipe());
    expect(json).toBe(
      '{"schemaVersion":1,"recipeVersion":"1.0.0","faultExperiment":"F1","donorId":"donor-video-2s",' +
        '"baseShift":{"num":"0","den":"1"},' +
        '"tracks":[{"trackId":1,"timescale":90000,"tickBoundaries":["0","292500","472500","652500"]}],' +
        '"segments":[' +
        '{"extinf":{"num":"2","den":"1"},"sampleDurationTotal":"180000","discontinuity":false,"gap":false},' +
        '{"extinf":{"num":"2","den":"1"},"sampleDurationTotal":"180000","discontinuity":false,"gap":false}]}',
    );
  });

  it('is independent of input key order and rational form', () => {
    const r = baseRecipe();
    const reordered = {
      segments: r.segments.map((s) => ({
        gap: s.gap,
        discontinuity: s.discontinuity,
        sampleDurationTotal: s.sampleDurationTotal,
        extinf: { den: 3n, num: 6n },
      })),
      tracks: r.tracks,
      baseShift: { num: 0n, den: 5n },
      donorId: r.donorId,
      faultExperiment: r.faultExperiment,
      recipeVersion: r.recipeVersion,
      schemaVersion: 1,
    };
    const normalized = normalizeRecipe(reordered) as TimelineRecipe;
    expect(canonicalRecipeJson(normalized)).toBe(canonicalRecipeJson(r));
    // Un-normalized rationals are reduced by the serializer itself.
    expect(canonicalRecipeJson({ ...r, baseShift: { num: 0n, den: 5n } })).toBe(canonicalRecipeJson(r));
  });

  it('omits f3 when absent and includes it in order when present', () => {
    expect(canonicalRecipeJson(baseRecipe())).not.toContain('f3');
    const withF3: TimelineRecipe = {
      ...baseRecipe(),
      faultExperiment: 'F3',
      f3: { offset: { num: 2n, den: 4n }, drift: { num: 0n, den: 9n } },
    };
    expect(canonicalRecipeJson(withF3)).toMatch(
      /,"f3":\{"offset":\{"num":"1","den":"2"\},"drift":\{"num":"0","den":"1"\}\}\}$/,
    );
  });

  it('round-trips through normalizeRecipe for generated recipes (BigInt beyond 2^53)', () => {
    const rat = fc
      .tuple(fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 6n }))
      .map(([num, den]) => ({ num, den }));
    const recipeArb = fc.record({
      schemaVersion: fc.constant(1 as const),
      recipeVersion: fc.constant('1.0.0'),
      faultExperiment: fc.constantFrom('F1', 'F2', 'F4', 'F5' as const),
      donorId: fc.constant('donor-video-2s'),
      baseShift: rat,
      tracks: fc.array(
        fc.record({
          trackId: fc.integer({ min: 1, max: 4 }),
          timescale: fc.integer({ min: 1, max: 192000 }),
          tickBoundaries: fc.array(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), { maxLength: 5 }),
        }),
        { maxLength: 2 },
      ),
      segments: fc.array(
        fc.record({
          extinf: rat,
          sampleDurationTotal: fc.bigInt({ min: 0n, max: 1n << 40n }),
          discontinuity: fc.boolean(),
          gap: fc.boolean(),
        }),
        { maxLength: 5 },
      ),
    });
    fc.assert(
      fc.property(recipeArb, (r) => {
        const once = normalizeRecipe(r) as TimelineRecipe;
        expect(normalizeRecipe(once)).toEqual(once);
        const json = canonicalRecipeJson(once);
        expect(canonicalRecipeJson(normalizeRecipe(JSON.parse(json)) as TimelineRecipe)).toBe(json);
        expect(canonicalRecipeJson(r as TimelineRecipe)).toBe(json);
      }),
      { numRuns: 100 },
    );
  });
});

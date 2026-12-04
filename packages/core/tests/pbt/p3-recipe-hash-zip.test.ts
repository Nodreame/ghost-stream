/**
 * Feature: ghost-stream, Property 3: Recipe normalization, hash round trip, and ZIP idempotence
 *
 * Three groups of properties, each run for at least 100 `fast-check` cases:
 *
 *  1. Normalization. For generated recipes (arbitrary schema-valid ones, and the F1-F5 preset builders with
 *     random parameters), `normalizeRecipe` applied twice equals once, and a "logically equivalent"
 *     rewrite of the recipe (every object's keys shuffled, every rational scaled by a random factor and
 *     optionally sign-flipped into `(-n)/(-d)`, every integer written as BigInt, decimal string or safe
 *     number) normalizes to byte-identical canonical JSON.
 *  2. Hash round trip. `decodeHash(encodeRecipe(r))` equals `normalizeRecipe(r)` for the short-code path
 *     (the built-in presets and equivalent rewrites of them) and the self-contained path. An
 *     `exceeds-budget` result is a typed outcome (checked separately), never a failure.
 *  3. ZIP. For graftable recipes (graft -> candidate patch -> `verifyProvenance`), a random
 *     Sender_Expectation and a random small stub `runtimeBundle` (0 to 4 short byte arrays):
 *       - `buildPack` twice, and again under several `process.env.TZ` zones, gives identical bytes;
 *       - with `runtimeBundle` omitted (or `{}`), twice gives identical bytes, no `runtime/` entry, and a
 *         manifest recording `runtime: { bundled: false, files: [] }`;
 *       - every permutation of the `runtimeBundle` key insertion order gives identical bytes;
 *       - `extractPack` -> rebuild with the extracted recipe, report, Sender_Expectation and `runtime/`
 *         entries reproduces the original ZIP byte-for-byte.
 *
 * No `@ghost-stream/web` import: the bundle is a fixed stub of short byte arrays, so no `hls.js` is needed.
 * Donor templates are loaded once, and the graft/patch/report work is memoized per scenario, so the ZIP
 * properties spend their time in `buildPack` (the thing under test).
 *
 * Failure reporting: errors are never swallowed. `fast-check` prints the seed, the replay path and the shrunk
 * counterexample (`verbose` is on). To replay: `FC_SEED=<seed> FC_PATH=<path> pnpm test:pbt`.
 *
 * **Validates: Requirements 26.1, 26.2, 26.3, 26.4, 26.5, 26.6, 26.7, 26.8, 26.9, 26.10, 5.1, 5.3, 5.4, 5.5,
 * 15.1, 15.2, 15.4, 15.5, 15.7, 16.1, 16.2, 16.3, 16.4, 16.8, 16.9, 16.10**
 */
import { strFromU8, unzipSync } from 'fflate';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { graftGhostStream } from '../../src/graft.js';
import type { GhostStreamOutput } from '../../src/graft.js';
import { HASH_BUDGET, decodeHash, encodeRecipe } from '../../src/hash-codec.js';
import {
  PACK_MANIFEST_FILE,
  PACK_RUNTIME_PREFIX,
  buildPack,
  extractPack,
} from '../../src/pack.js';
import type { BuildPackInput, PackManifest, SenderExpectation } from '../../src/pack.js';
import { applyCandidatePatch } from '../../src/patch.js';
import type { PatchTarget } from '../../src/patch.js';
import { builtInPresets } from '../../src/presets/index.js';
import { buildF1Recipe } from '../../src/presets/f1.js';
import { buildF2CounterExampleRecipe, buildF2Recipe } from '../../src/presets/f2.js';
import { buildF3Recipe } from '../../src/presets/f3.js';
import { buildF4Recipe } from '../../src/presets/f4.js';
import { buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe } from '../../src/presets/f5.js';
import { verifyProvenance } from '../../src/provenance.js';
import type { MediaProvenanceReport } from '../../src/provenance.js';
import { canonicalRecipeJson, normalizeRecipe } from '../../src/recipe/index.js';
import type { TimelineRecipe } from '../../src/recipe/index.js';
import type { Rational } from '../../src/timeline/rational.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const NUM_RUNS = 100;
const FC_SEED = process.env['FC_SEED'];
const FC_PATH = process.env['FC_PATH'];
const fcParams = (numRuns: number = NUM_RUNS): fc.Parameters<unknown> => ({
  numRuns,
  verbose: fc.VerbosityLevel.Verbose, // print the shrink path with the seed on failure
  ...(FC_SEED !== undefined ? { seed: Number(FC_SEED) } : {}),
  ...(FC_PATH !== undefined ? { path: FC_PATH } : {}),
});
/** Per-test timeout: the file as a whole is expected to run in well under a minute. */
const TEST_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------------------------
// Donor templates, loaded once outside the property loops
// ---------------------------------------------------------------------------------------------

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;
function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}
const TEMPLATES: Record<string, DonorTemplate> = {
  'donor-video-2s': donorTemplate('donor-video-2s'),
  'donor-av-beat': donorTemplate('donor-av-beat'),
};
const bigintReplacer = (_key: string, v: unknown): unknown => (typeof v === 'bigint' ? `${v}n` : v);
const describeError = (e: unknown): string => JSON.stringify(e, bigintReplacer);

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const template = TEMPLATES[recipe.donorId];
  if (template === undefined) throw new Error(`no cached donor template for ${recipe.donorId}`);
  const out = graftGhostStream(recipe, template);
  if (isTypedError(out)) throw new Error(`graft failed: ${describeError(out)}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Logically-equivalent rewrites of a recipe
// ---------------------------------------------------------------------------------------------

/** Small deterministic PRNG (mulberry32), so a rewrite is a pure function of one shrinkable integer. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const pick = (rng: Rng, n: number): number => Math.floor(rng() * n);
function shuffled<T>(rng: Rng, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = pick(rng, i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}
/** A plain object whose keys are inserted in a random order. */
function mkObject(rng: Rng, entries: Array<[string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of shuffled(rng, entries)) out[k] = v;
  return out;
}
/** An integer as a BigInt, a decimal string, or (when safe) a JS number. */
function scrambleInt(rng: Rng, v: bigint): unknown {
  const mode = pick(rng, 3);
  if (mode === 1) return v.toString();
  if (mode === 2 && v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(v);
  return v;
}
/** The same rational as `(k*n)/(k*d)`, optionally both negated, with integer fields written in mixed forms. */
function scrambleRational(rng: Rng, r: Rational): unknown {
  const k = BigInt(1 + pick(rng, 1000));
  const sign = rng() < 0.5 ? -1n : 1n;
  return mkObject(rng, [
    ['num', scrambleInt(rng, r.num * k * sign)],
    ['den', scrambleInt(rng, r.den * k * sign)],
  ]);
}
function scrambleRecipe(seed: number, r: TimelineRecipe): unknown {
  const rng = makeRng(seed);
  const entries: Array<[string, unknown]> = [
    ['schemaVersion', r.schemaVersion],
    ['recipeVersion', r.recipeVersion],
    ['faultExperiment', r.faultExperiment],
    ['donorId', r.donorId],
    ['baseShift', scrambleRational(rng, r.baseShift)],
    [
      'tracks',
      r.tracks.map((t) =>
        mkObject(rng, [
          ['trackId', t.trackId],
          ['timescale', t.timescale],
          ['tickBoundaries', t.tickBoundaries.map((b) => scrambleInt(rng, b))],
        ]),
      ),
    ],
    [
      'segments',
      r.segments.map((s) =>
        mkObject(rng, [
          ['extinf', scrambleRational(rng, s.extinf)],
          ['sampleDurationTotal', scrambleInt(rng, s.sampleDurationTotal)],
          ['discontinuity', s.discontinuity],
          ['gap', s.gap],
        ]),
      ),
    ],
  ];
  if (r.f3 !== undefined) {
    entries.push([
      'f3',
      mkObject(rng, [
        ['offset', scrambleRational(rng, r.f3.offset)],
        ['drift', scrambleRational(rng, r.f3.drift)],
      ]),
    ]);
  }
  return mkObject(rng, entries);
}

// ---------------------------------------------------------------------------------------------
// Generators: recipes
// ---------------------------------------------------------------------------------------------

const MAX_U64 = (1n << 64n) - 1n;
const u32Arb = fc.integer({ min: 1, max: 0xffff_ffff });
const rationalArb = (signed: boolean): fc.Arbitrary<Rational> =>
  fc.record({
    num: fc.bigInt({ min: signed ? -(10n ** 12n) : 0n, max: 10n ** 12n }),
    den: fc.bigInt({ min: 1n, max: 10n ** 6n }), // not in lowest terms on purpose
  });
const tickArb = fc.oneof(fc.bigInt({ min: 0n, max: 100_000n }), fc.bigInt({ min: 0n, max: MAX_U64 }));
const nameArb = fc.string({ unit: 'binary', minLength: 1, maxLength: 8 });

/** Any schema-valid recipe, not necessarily graftable. Up to 8 segments, so a few exceed the hash budget. */
const genericRecipeArb: fc.Arbitrary<TimelineRecipe> = fc
  .record({
    faultExperiment: fc.constantFrom(...(['F1', 'F2', 'F3', 'F4', 'F5'] as const)),
    recipeVersion: nameArb,
    donorId: nameArb,
    baseShift: rationalArb(false),
    tracks: fc.array(
      fc.record({
        trackId: u32Arb,
        timescale: u32Arb,
        tickBoundaries: fc.array(tickArb, { maxLength: 8 }),
      }),
      { maxLength: 3 },
    ),
    segments: fc.array(
      fc.record({
        extinf: rationalArb(false),
        sampleDurationTotal: tickArb,
        discontinuity: fc.boolean(),
        gap: fc.boolean(),
      }),
      { maxLength: 8 },
    ),
    f3: fc.record({ offset: rationalArb(true), drift: rationalArb(true) }),
  })
  .map(({ f3, ...rest }) => ({
    schemaVersion: 1 as const,
    ...rest,
    ...(rest.faultExperiment === 'F3' ? { f3 } : {}),
  }));

// Graftable scenarios: the F1-F5 builders with random parameters.
const idxArb = fc.integer({ min: 0, max: 3 });
const smallRationalArb = (bound: number): fc.Arbitrary<Rational> =>
  fc
    .constantFrom(1, 2, 3, 4, 7, 10, 20, 48, 100, 200)
    .chain((den) =>
      fc.integer({ min: -bound * den, max: bound * den }).map((num) => ({ num: BigInt(num), den: BigInt(den) })),
    );
type Scenario =
  | { kind: 'F1' }
  | { kind: 'F5'; jump: 'absorbed' | 'boundary' }
  | { kind: 'F2'; idx: number; missing: boolean }
  | { kind: 'F3'; offset: Rational; drift: Rational }
  | { kind: 'F4'; segments: Array<{ extinfMs: number; delta: number }> };
const scenarioArb: fc.Arbitrary<Scenario> = fc.oneof(
  fc.constant<Scenario>({ kind: 'F1' }),
  fc.constantFrom(...(['absorbed', 'boundary'] as const)).map((jump): Scenario => ({ kind: 'F5', jump })),
  fc.record({ idx: idxArb, missing: fc.boolean() }).map(({ idx, missing }): Scenario => ({ kind: 'F2', idx, missing })),
  fc
    .record({
      offset: fc.oneof({ weight: 6, arbitrary: smallRationalArb(3) }, { weight: 1, arbitrary: fc.constant({ num: 0n, den: 1n }) }),
      drift: fc.oneof({ weight: 6, arbitrary: smallRationalArb(2) }, { weight: 1, arbitrary: fc.constant({ num: 0n, den: 1n }) }),
    })
    .map(({ offset, drift }): Scenario => ({ kind: 'F3', offset, drift })),
  fc
    .record({
      segments: fc.array(
        fc.record({ extinfMs: fc.integer({ min: 1000, max: 5000 }), delta: fc.integer({ min: -500, max: 2000 }) }),
        { minLength: 4, maxLength: 4 },
      ),
      forced: idxArb,
    })
    .map(({ segments, forced }): Scenario => {
      const segs = segments.map((s) => ({ ...s }));
      // At least one segment diverges, so the F4 patch's default target resolves.
      if (segs.every((s) => s.delta === 0)) segs[forced]!.delta = 1;
      return { kind: 'F4', segments: segs };
    }),
);
function recipeOf(s: Scenario): TimelineRecipe {
  switch (s.kind) {
    case 'F1':
      return buildF1Recipe();
    case 'F5':
      return s.jump === 'absorbed' ? buildF5AbsorbedJumpRecipe() : buildF5BoundaryRecipe();
    case 'F2':
      return s.missing ? buildF2CounterExampleRecipe(s.idx) : buildF2Recipe(s.idx);
    case 'F3':
      return buildF3Recipe(s.offset, s.drift);
    case 'F4':
      return buildF4Recipe(
        s.segments.map((x) => ({ num: BigInt(x.extinfMs), den: 1000n })),
        s.segments.map((x) => BigInt(x.extinfMs + x.delta)),
      );
  }
}
/** The F2 counter-example has no tag to remove, so its patch needs the omitted segment as an explicit target. */
function patchTargetOf(s: Scenario): PatchTarget {
  return s.kind === 'F2' && s.missing ? { segmentIndex: s.idx } : {};
}

// ---------------------------------------------------------------------------------------------
// Generators: pack inputs
// ---------------------------------------------------------------------------------------------

const jsonKeyArb = fc.string({ maxLength: 6 }).filter((k) => k !== '__proto__');
const jsonValueArb: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', maxDepth: 3 },
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.string({ maxLength: 8 }),
    fc.bigInt(),
    fc.array(tie('value'), { maxLength: 3 }),
    fc.dictionary(jsonKeyArb, tie('value'), { maxKeys: 3 }),
  ),
})).value;
const senderExpectationArb: fc.Arbitrary<SenderExpectation> = fc.record({
  schemaVersion: fc.constant(1 as const),
  structuralPredictions: fc.array(
    fc.record({ faultExperiment: fc.constantFrom('F1', 'F2', 'F3', 'F4', 'F5'), prediction: fc.string({ maxLength: 20 }) }),
    { maxLength: 3 },
  ),
  senderObservations: fc.array(
    fc.record({ evidenceLayer: fc.constantFrom(...(['structural', 'player', 'observable'] as const)), record: jsonValueArb }),
    { maxLength: 3 },
  ),
});

/** Keys that cannot collide as file/directory paths (no key is a directory prefix of another). */
const RUNTIME_KEY_POOL = ['hls.min.js', 'hls.v16.min.js', 'nested/a.js', 'nested/deep/b.js', 'a-b_c.txt', 'z'];
/** 0..4 runtime entries with short byte arrays, as ordered `[key, bytes]` pairs. */
const runtimeEntriesArb: fc.Arbitrary<Array<[string, Uint8Array]>> = fc.uniqueArray(
  fc.tuple(fc.constantFrom(...RUNTIME_KEY_POOL), fc.uint8Array({ maxLength: 8 })),
  { selector: ([key]) => key, minLength: 0, maxLength: 4 },
);
const bundleOf = (entries: ReadonlyArray<readonly [string, Uint8Array]>): Record<string, Uint8Array> => {
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of entries) out[k] = v;
  return out;
};
const permutations = <T>(xs: readonly T[]): T[][] =>
  xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

const TZ_ZONES = [
  'UTC',
  'Pacific/Auckland',
  'America/Los_Angeles',
  'Asia/Kolkata',
  'Pacific/Chatham',
  'Pacific/Kiritimati',
  'America/St_Johns',
  'Pacific/Pago_Pago',
];

// ---------------------------------------------------------------------------------------------
// Pack helpers
// ---------------------------------------------------------------------------------------------

interface Prepared {
  readonly recipe: TimelineRecipe;
  readonly broken: GhostStreamOutput;
  readonly patched: GhostStreamOutput;
  readonly report: MediaProvenanceReport;
  readonly patchTarget: PatchTarget;
}
const preparedCache = new Map<string, Prepared>();
/** graft -> candidate patch -> verifyProvenance, memoized per scenario. */
function prepare(s: Scenario): Prepared {
  const key = JSON.stringify(s, bigintReplacer);
  const cached = preparedCache.get(key);
  if (cached !== undefined) return cached;
  const recipe = recipeOf(s);
  const broken = graft(recipe);
  const patchTarget = patchTargetOf(s);
  const patched = applyCandidatePatch(broken, recipe.faultExperiment, patchTarget);
  if ('kind' in patched) throw new Error(`patch failed: ${describeError(patched)}`);
  const report = verifyProvenance(broken, recipe, TEMPLATES[recipe.donorId] as DonorTemplate);
  const prepared: Prepared = { recipe, broken, patched: patched.output, report, patchTarget };
  preparedCache.set(key, prepared);
  return prepared;
}
function packInput(
  p: Prepared,
  senderExpectation: SenderExpectation,
  runtimeBundle: Readonly<Record<string, Uint8Array>> | undefined,
): BuildPackInput {
  return { recipe: p.recipe, broken: p.broken, patched: p.patched, report: p.report, senderExpectation, runtimeBundle };
}
function build(input: BuildPackInput): Uint8Array {
  const out = buildPack(input);
  if ('kind' in out) throw new Error(`buildPack failed: ${describeError(out)}`);
  return out;
}
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
/** `expect(...).toEqual` on two large byte arrays prints megabytes on failure; compare and report digests of the difference instead. */
function expectIdenticalZip(actual: Uint8Array, expected: Uint8Array, what: string): void {
  if (sameBytes(actual, expected)) return;
  const a = unzipSync(actual);
  const e = unzipSync(expected);
  const differing = [...new Set([...Object.keys(a), ...Object.keys(e)])]
    .filter((name) => a[name] === undefined || e[name] === undefined || !sameBytes(a[name]!, e[name]!))
    .sort();
  throw new Error(
    `${what}: ZIP bytes differ (${actual.length} vs ${expected.length} bytes); differing entries: ${JSON.stringify(differing)}`,
  );
}
function extract(zip: Uint8Array) {
  const out = extractPack(zip);
  if ('kind' in out) throw new Error(`extractPack failed: ${describeError(out)}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Property 3, part 1: normalization
// ---------------------------------------------------------------------------------------------

const recipeOrScenarioArb: fc.Arbitrary<TimelineRecipe> = fc.oneof(genericRecipeArb, scenarioArb.map(recipeOf));
const seedArb = fc.integer({ min: 0, max: 0xffff_ffff });

function mustNormalize(input: unknown): TimelineRecipe {
  const out = normalizeRecipe(input);
  if ('kind' in out) throw new Error(`normalizeRecipe rejected a valid recipe: ${describeError(out)}`);
  return out;
}

describe('Feature: ghost-stream, Property 3: recipe normalization', () => {
  it('normalizing twice equals normalizing once', () => {
    fc.assert(
      fc.property(recipeOrScenarioArb, (r) => {
        const once = mustNormalize(r);
        const twice = mustNormalize(once);
        expect(twice).toEqual(once);
        expect(canonicalRecipeJson(twice)).toBe(canonicalRecipeJson(once));
        // The JSON-parsed form (BigInt as decimal strings) is the same recipe.
        expect(canonicalRecipeJson(mustNormalize(JSON.parse(canonicalRecipeJson(once))))).toBe(canonicalRecipeJson(once));
        // Rationals are in lowest terms with a positive denominator.
        for (const q of [once.baseShift, ...once.segments.map((s) => s.extinf)]) {
          expect(q.den > 0n).toBe(true);
          expect(q.num === 0n ? q.den === 1n : true).toBe(true);
        }
      }),
      fcParams(),
    );
  }, TEST_TIMEOUT_MS);

  it('logically equivalent recipes (key order, equal rationals in other forms) give byte-identical canonical JSON', () => {
    fc.assert(
      fc.property(recipeOrScenarioArb, seedArb, seedArb, (r, seedA, seedB) => {
        const reference = canonicalRecipeJson(mustNormalize(r));
        const a = mustNormalize(scrambleRecipe(seedA, r));
        const b = mustNormalize(scrambleRecipe(seedB, r));
        expect(canonicalRecipeJson(a)).toBe(reference);
        expect(canonicalRecipeJson(b)).toBe(reference);
        // The canonical writer itself ignores the representation of the in-memory input.
        expect(canonicalRecipeJson(r)).toBe(reference);
        expect(a).toEqual(b);
      }),
      fcParams(),
    );
  }, TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------------------------
// Property 3, part 2: hash round trip
// ---------------------------------------------------------------------------------------------

const URL_SAFE = /^[A-Za-z0-9._-]+$/;

/** Returns the outcome kind. `exceeds-budget` is a valid typed outcome, so it is not a failure. */
function checkHashRoundTrip(r: TimelineRecipe, equivalentSeed: number): 'preset' | 'self-contained' | 'exceeds-budget' {
  const normalized = mustNormalize(r);
  const encoded = encodeRecipe(r);
  if ('field' in encoded) throw new Error(`encodeRecipe rejected a valid recipe: ${describeError(encoded)}`);
  // Equivalent rewrites encode to the same string (the encoder normalizes first).
  const rewritten = encodeRecipe(mustNormalize(scrambleRecipe(equivalentSeed, r)));
  expect(rewritten).toEqual(encoded);
  expect(encodeRecipe(r)).toEqual(encoded); // deterministic
  if (encoded.kind === 'exceeds-budget') {
    expect(encoded.length).toBeGreaterThan(HASH_BUDGET);
    expect(encoded.budget).toBe(HASH_BUDGET);
    expect(encoded.message.length).toBeGreaterThan(0);
    return 'exceeds-budget';
  }
  const hash = encoded.kind === 'preset' ? encoded.code : encoded.hash;
  expect(hash.length).toBeLessThanOrEqual(HASH_BUDGET);
  expect(hash).toMatch(URL_SAFE);
  expect(decodeHash(hash)).toEqual(normalized);
  expect(decodeHash(`#${hash}`)).toEqual(normalized);
  return encoded.kind;
}

describe('Feature: ghost-stream, Property 3: hash round trip', () => {
  it('decodeHash(encodeRecipe(r)) equals the normalized recipe for arbitrary and graftable recipes', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(recipeOrScenarioArb, seedArb, (r, seed) => {
        seen.add(checkHashRoundTrip(r, seed));
      }),
      fcParams(),
    );
    // The generators reach both self-contained hashes and the typed exceeds-budget outcome.
    expect(seen.has('self-contained')).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('built-in presets, and equivalent rewrites of them, encode to their short code and decode back', () => {
    fc.assert(
      fc.property(fc.constantFrom(...builtInPresets), seedArb, (preset, seed) => {
        const recipe = preset.build();
        expect(checkHashRoundTrip(recipe, seed)).toBe('preset');
        const encoded = encodeRecipe(mustNormalize(scrambleRecipe(seed, recipe)));
        expect(encoded).toEqual({ kind: 'preset', code: `p1.${preset.id}.${preset.version}` });
      }),
      fcParams(),
    );
  }, TEST_TIMEOUT_MS);

  it('a recipe over the URL budget is the typed exceeds-budget outcome, not a failure or a truncated hash', () => {
    const big: TimelineRecipe = {
      ...buildF4Recipe(),
      segments: Array.from({ length: 120 }, () => ({
        extinf: { num: 2n, den: 1n },
        sampleDurationTotal: 2000n,
        discontinuity: false,
        gap: false,
      })),
    };
    expect(checkHashRoundTrip(big, 1)).toBe('exceeds-budget');
  });
});

// ---------------------------------------------------------------------------------------------
// Property 3, part 3: ZIP idempotence
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 3: ZIP idempotence', () => {
  it('the TZ zones used below really change the process time zone', () => {
    const original = process.env['TZ'];
    try {
      const offsets = new Set<number>();
      for (const tz of TZ_ZONES) {
        process.env['TZ'] = tz;
        offsets.add(new Date(2020, 6, 1, 12).getTimezoneOffset());
      }
      expect(offsets.size).toBeGreaterThan(4);
    } finally {
      if (original === undefined) delete process.env['TZ'];
      else process.env['TZ'] = original;
    }
  });

  it('building twice, and under different TZ values, gives byte-identical ZIPs', () => {
    const original = process.env['TZ'];
    try {
      fc.assert(
        fc.property(
          scenarioArb,
          senderExpectationArb,
          runtimeEntriesArb,
          fc.subarray(TZ_ZONES, { minLength: 2, maxLength: 3 }),
          (scenario, sender, entries, zones) => {
            const input = packInput(prepare(scenario), sender, bundleOf(entries));
            const first = build(input);
            expectIdenticalZip(build(input), first, 'second build');
            for (const tz of zones) {
              process.env['TZ'] = tz;
              expectIdenticalZip(build(input), first, `build under TZ=${tz}`);
            }
            if (original === undefined) delete process.env['TZ'];
            else process.env['TZ'] = original;
            // The runtime/ entries are exactly the stub bundle, and the pack passes its own allowlist.
            expect(extract(first).runtime).toEqual(bundleOf(entries));
          },
        ),
        fcParams(),
      );
    } finally {
      if (original === undefined) delete process.env['TZ'];
      else process.env['TZ'] = original;
    }
  }, TEST_TIMEOUT_MS);

  it('with runtimeBundle omitted, building twice gives identical ZIPs with no runtime/ entry and "bundled": false', () => {
    fc.assert(
      fc.property(scenarioArb, senderExpectationArb, (scenario, sender) => {
        const p = prepare(scenario);
        const first = build(packInput(p, sender, undefined));
        expectIdenticalZip(build(packInput(p, sender, undefined)), first, 'second omitted build');
        // An empty bundle is the same as an omitted one.
        expectIdenticalZip(build(packInput(p, sender, {})), first, 'empty bundle');
        const files = unzipSync(first);
        expect(Object.keys(files).some((name) => name.startsWith(PACK_RUNTIME_PREFIX))).toBe(false);
        const pm = JSON.parse(strFromU8(files[PACK_MANIFEST_FILE]!)) as PackManifest;
        expect(pm.runtime).toEqual({ bundled: false, files: [] });
        expect(strFromU8(files[PACK_MANIFEST_FILE]!)).toContain('"bundled": false');
        expect(extract(first).runtime).toEqual({});
      }),
      fcParams(),
    );
  }, TEST_TIMEOUT_MS);

  it('every permutation of the runtimeBundle key insertion order gives a byte-identical ZIP', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        senderExpectationArb,
        fc.uniqueArray(
          fc.tuple(fc.constantFrom(...RUNTIME_KEY_POOL), fc.uint8Array({ maxLength: 8 })),
          { selector: ([key]) => key, minLength: 2, maxLength: 4 },
        ),
        (scenario, sender, entries) => {
          const p = prepare(scenario);
          const reference = build(packInput(p, sender, bundleOf(entries)));
          const orders = permutations(entries);
          expect(orders).toHaveLength(entries.length === 2 ? 2 : entries.length === 3 ? 6 : 24);
          for (const order of orders) {
            expectIdenticalZip(
              build(packInput(p, sender, bundleOf(order))),
              reference,
              `insertion order ${JSON.stringify(order.map(([k]) => k))}`,
            );
          }
        },
      ),
      fcParams(),
    );
  }, TEST_TIMEOUT_MS);

  it('extracting recipe and runtime/ entries and rebuilding with them reproduces the ZIP byte-for-byte', () => {
    fc.assert(
      fc.property(scenarioArb, senderExpectationArb, runtimeEntriesArb, (scenario, sender, entries) => {
        const p = prepare(scenario);
        const bundle = bundleOf(entries);
        const zip = build(packInput(p, sender, bundle));
        const extracted = extract(zip);
        // The extracted recipe is the normalized broken recipe; the runtime entries are the stub bundle.
        expect(canonicalRecipeJson(extracted.recipe)).toBe(canonicalRecipeJson(p.recipe));
        expect(extracted.runtime).toEqual(bundle);
        expect(extracted.manifest.runtime.bundled).toBe(entries.length > 0);
        // Rebuild: regrafted from the extracted recipe, with the extracted report, Sender_Expectation and runtime.
        const broken = graft(extracted.recipe);
        const patched = applyCandidatePatch(broken, extracted.recipe.faultExperiment, p.patchTarget);
        if ('kind' in patched) throw new Error(`patch failed: ${describeError(patched)}`);
        const rebuilt = build({
          recipe: extracted.recipe,
          broken,
          patched: patched.output,
          report: extracted.report,
          senderExpectation: extracted.senderExpectation,
          runtimeBundle: extracted.runtime,
        });
        expectIdenticalZip(rebuilt, zip, 'rebuild from extracted entries');
      }),
      fcParams(),
    );
  }, TEST_TIMEOUT_MS);
});

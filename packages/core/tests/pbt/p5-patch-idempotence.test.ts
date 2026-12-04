/**
 * Feature: ghost-stream, Property 5: Candidate patch idempotence and isolation
 *
 * Generated `GhostStreamOutput` values come from grafting the F1-F5 preset recipes onto their donors, with
 * randomized target indices (F1, F2, F4, F5), randomized F3 offset and drift (signed rationals, including
 * ones that need a non-zero `baseShift` and ones that fall between audio ticks), and randomized F4
 * `EXTINF` / media durations. The applicable Candidate_Patch is then applied through `applyCandidatePatch`.
 *
 * For every case:
 *  - applying the patch to its own output equals applying it once (the same object comes back, the diff is a
 *    no-op, and a structural comparison finds nothing different);
 *  - the input is not mutated;
 *  - the whole-output diff between input and patched output is limited to the single targeted field (and the
 *    fields that are that field's own mirror: the recipe copy, the playlist model, the playlist text, and for
 *    F3 the audio `tfdt` bytes and timings);
 *  - non-target tracks, non-target segments, the init segment, `baseShift` and every `mdat` payload byte are
 *    identical, and the `mdat` payloads still match the donor manifest SHA-256;
 *  - the structured diff lists exactly one changed field.
 *
 * F4 and `#EXT-X-TARGETDURATION`: the F4 patch recomputes the header from the new `EXTINF` values
 * (`max(1, ceil(max EXTINF))`) because a playlist whose `EXTINF` exceeds its target duration is invalid HLS.
 * It is derived from the one targeted `EXTINF`, not a second variable, so it is the only extra line and
 * model field allowed, and it must equal the derived value. The structured diff still lists only `EXTINF`.
 *
 * Failure reporting: errors are never swallowed. `fast-check` prints the seed, the replay path and the shrunk
 * counterexample (`verbose` is on). To replay: `FC_SEED=<seed> FC_PATH=<path> pnpm test:pbt`.
 *
 * **Validates: Requirements 28.1, 28.2, 28.3, 28.4, 28.5, 28.6, 13.1, 13.2, 13.3, 13.4**
 */
import fc from 'fast-check';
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
import { applyCandidatePatch } from '../../src/patch.js';
import type { PatchResult, PatchTarget } from '../../src/patch.js';
import { buildF1Recipe } from '../../src/presets/f1.js';
import { buildF2CounterExampleRecipe, buildF2Recipe } from '../../src/presets/f2.js';
import { buildF3Recipe } from '../../src/presets/f3.js';
import { buildF4Recipe } from '../../src/presets/f4.js';
import { buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe } from '../../src/presets/f5.js';
import type { FaultExperimentId, TimelineRecipe } from '../../src/recipe/index.js';
import type { Rational } from '../../src/timeline/rational.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const NUM_RUNS = 200;
const FC_SEED = process.env['FC_SEED'];
const FC_PATH = process.env['FC_PATH'];

const fcParams = (numRuns: number): fc.Parameters<unknown> => ({
  numRuns,
  verbose: fc.VerbosityLevel.Verbose, // print the shrink path with the seed on failure
  ...(FC_SEED !== undefined ? { seed: Number(FC_SEED) } : {}),
  ...(FC_PATH !== undefined ? { path: FC_PATH } : {}),
});

// ---------------------------------------------------------------------------------------------
// Donor templates, loaded once outside the property loop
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

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const template = TEMPLATES[recipe.donorId];
  if (template === undefined) throw new Error(`no cached donor template for ${recipe.donorId}`);
  const out = graftGhostStream(recipe, template);
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Scenario generators
// ---------------------------------------------------------------------------------------------
const idxArb = fc.integer({ min: 0, max: 3 });
/** `default` = no target given, `same` = the fault's own segment, `other` = any segment (often a no-op). */
const targetModeArb = fc.constantFrom('default', 'same', 'other');

type Scenario =
  | { kind: 'F1'; target: number | undefined }
  | { kind: 'F5'; jump: 'absorbed' | 'boundary'; target: number | undefined }
  | { kind: 'F2'; recipeIdx: number; missing: boolean; target: number | undefined }
  | { kind: 'F3'; offset: Rational; drift: Rational }
  | {
      kind: 'F4';
      /** Per segment: `EXTINF` in milliseconds and media duration minus `EXTINF` (0 = no divergence). */
      segments: Array<{ extinfMs: number; delta: number }>;
      target: number | undefined;
    };

const f1Arb: fc.Arbitrary<Scenario> = fc
  .record({ mode: targetModeArb, other: idxArb })
  .map(({ mode, other }) => ({
    kind: 'F1' as const,
    // The F1 preset's own segment is 1 (default target).
    target: mode === 'default' ? undefined : mode === 'same' ? 1 : other,
  }));

const f5Arb: fc.Arbitrary<Scenario> = fc
  .record({ jump: fc.constantFrom('absorbed', 'boundary'), mode: targetModeArb, other: idxArb })
  .map(({ jump, mode, other }) => ({
    kind: 'F5' as const,
    jump,
    target: mode === 'default' ? undefined : mode === 'same' ? 1 : other,
  }));

const f2Arb: fc.Arbitrary<Scenario> = fc
  .record({ recipeIdx: idxArb, missing: fc.boolean(), mode: targetModeArb, other: idxArb })
  .map(({ recipeIdx, missing, mode, other }) => {
    let target: number | undefined = mode === 'default' ? undefined : mode === 'same' ? recipeIdx : other;
    // The missing-segment counter-example has no tag, so a default target is a PatchError by design.
    if (missing && target === undefined) target = recipeIdx;
    return { kind: 'F2' as const, recipeIdx, missing, target };
  });

/** A rational `n / d` with `|n / d| <= bound`. Denominators include ones that fall between audio ticks. */
const rationalArb = (bound: number): fc.Arbitrary<Rational> =>
  fc
    .constantFrom(1, 2, 3, 4, 7, 10, 20, 48, 100, 200)
    .chain((den) =>
      fc.integer({ min: -bound * den, max: bound * den }).map((num) => ({ num: BigInt(num), den: BigInt(den) })),
    );

const f3Arb: fc.Arbitrary<Scenario> = fc
  .record({
    offset: fc.oneof({ weight: 6, arbitrary: rationalArb(3) }, { weight: 1, arbitrary: fc.constant({ num: 0n, den: 1n }) }),
    drift: fc.oneof({ weight: 6, arbitrary: rationalArb(2) }, { weight: 1, arbitrary: fc.constant({ num: 0n, den: 1n }) }),
  })
  .map((s) => ({ kind: 'F3' as const, ...s }));

const f4Arb: fc.Arbitrary<Scenario> = fc
  .record({
    segments: fc.array(
      fc.record({
        extinfMs: fc.integer({ min: 1000, max: 5000 }),
        delta: fc.oneof(
          { weight: 1, arbitrary: fc.constant(0) },
          { weight: 3, arbitrary: fc.integer({ min: -500, max: 2000 }) },
        ),
      }),
      { minLength: 4, maxLength: 4 },
    ),
    forced: idxArb,
    mode: targetModeArb,
    other: idxArb,
  })
  .map(({ segments, forced, mode, other }) => {
    // At least one segment diverges, so the default target always resolves.
    const segs = segments.map((s) => ({ ...s }));
    if (segs.every((s) => s.delta === 0)) segs[forced]!.delta = 1;
    const firstDivergent = segs.findIndex((s) => s.delta !== 0);
    return {
      kind: 'F4' as const,
      segments: segs,
      target: mode === 'default' ? undefined : mode === 'same' ? firstDivergent : other,
    };
  });

const scenarioArb: fc.Arbitrary<Scenario> = fc.oneof(f1Arb, f2Arb, f3Arb, f4Arb, f5Arb);

function recipeOf(s: Scenario): TimelineRecipe {
  switch (s.kind) {
    case 'F1':
      return buildF1Recipe();
    case 'F5':
      return s.jump === 'absorbed' ? buildF5AbsorbedJumpRecipe() : buildF5BoundaryRecipe();
    case 'F2':
      return s.missing ? buildF2CounterExampleRecipe(s.recipeIdx) : buildF2Recipe(s.recipeIdx);
    case 'F3':
      return buildF3Recipe(s.offset, s.drift);
    case 'F4':
      return buildF4Recipe(
        s.segments.map((x) => ({ num: BigInt(x.extinfMs), den: 1000n })),
        s.segments.map((x) => BigInt(x.extinfMs + x.delta)),
      );
  }
}

// ---------------------------------------------------------------------------------------------
// Structural diff: the list of leaf paths at which two values differ
// ---------------------------------------------------------------------------------------------
const isRational = (v: unknown): v is Rational =>
  typeof v === 'object' &&
  v !== null &&
  Object.keys(v).length === 2 &&
  typeof (v as Rational).num === 'bigint' &&
  typeof (v as Rational).den === 'bigint';

/** Leaf paths at which `a` and `b` differ. `Rational`s and `Uint8Array`s are leaves (equal by value). */
function leafDiff(a: unknown, b: unknown, path = '', out: string[] = []): string[] {
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    let same = a.length === b.length;
    for (let i = 0; same && i < a.length; i++) if (a[i] !== b[i]) same = false;
    if (!same) out.push(path);
  } else if (isRational(a) && isRational(b)) {
    if (a.num * b.den !== b.num * a.den) out.push(path);
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}.length`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) leafDiff(a[i], b[i], `${path}[${i}]`, out);
  } else if (
    typeof a === 'object' && a !== null && typeof b === 'object' && b !== null &&
    !Array.isArray(a) && !Array.isArray(b) && !(a instanceof Uint8Array) && !(b instanceof Uint8Array)
  ) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of [...keys].sort()) {
      leafDiff((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path === '' ? key : `${path}.${key}`, out);
    }
  } else if (!Object.is(a, b)) {
    out.push(path);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Helpers over outputs
// ---------------------------------------------------------------------------------------------
const F3_AUDIO = 2;

function parseSegment(out: GhostStreamOutput, k: number) {
  const init = parseInitSegment(out.initSegment);
  if (isParseError(init)) throw new Error('init parse failed');
  const bytes = out.mediaSegments[k];
  if (bytes === null || bytes === undefined) return null;
  const seg = parseMediaSegment(bytes, init);
  if (isParseError(seg)) throw new Error(`segment ${k} parse failed`);
  return { seg, bytes };
}

/** Every present segment's single `mdat` payload must hash to the donor manifest value. */
function expectMdatMatchesDonor(out: GhostStreamOutput): void {
  const entry = manifest.donors[out.donorId];
  if (entry === undefined) throw new Error(`donor ${out.donorId} not in manifest`);
  out.mediaSegments.forEach((bytes, k) => {
    if (bytes === null) return;
    const parsed = parseSegment(out, k)!;
    const payloads = extractMdatPayloads(parsed.seg, bytes);
    expect(payloads).toHaveLength(1);
    expect(sha256Hex(payloads[0]!)).toBe(entry.segments[k]!.mdatSha256);
  });
}

const sortedEq = (actual: string[], expected: string[]): void => {
  expect([...actual].sort()).toEqual([...expected].sort());
};

/** Index of the segment named by `diff.field` (`segments[i].<name>`), or `null`. */
function indexOfField(field: string, name: string): number | null {
  const m = new RegExp(`^segments\\[(\\d+)\\]\\.${name}$`).exec(field);
  return m === null ? null : Number(m[1]);
}

const segmentUriLine = (lines: string[], uri: string): number => lines.indexOf(uri);

// ---------------------------------------------------------------------------------------------
// Per-fault isolation checks (effective patches only)
// ---------------------------------------------------------------------------------------------
function expectIsolation(
  fault: FaultExperimentId,
  input: GhostStreamOutput,
  first: PatchResult,
  segmentIndex: number | null,
): void {
  const out = first.output;
  const changed = leafDiff(input, out);
  const before = input.playlistText.split('\n');
  const after = out.playlistText.split('\n');

  switch (fault) {
    case 'F1':
    case 'F5': {
      const i = segmentIndex!;
      expect(first.diff).toEqual({ field: `segments[${i}].discontinuity`, before: false, after: true });
      sortedEq(changed, [
        `recipe.segments[${i}].discontinuity`,
        `playlist.segments[${i}].discontinuity`,
        'playlistText',
      ]);
      // Exactly one `#EXT-X-DISCONTINUITY` line is inserted, right before segment i's URI; all else equal.
      expect(after).toHaveLength(before.length + 1);
      const uriAt = segmentUriLine(after, out.playlist.segments[i]!.uri);
      const insertedAt = after.findIndex((l, n) => l !== before[n]);
      expect(after[insertedAt]).toBe('#EXT-X-DISCONTINUITY');
      expect(insertedAt).toBeLessThan(uriAt);
      expect(after.slice(insertedAt + 1, uriAt).every((l) => l.startsWith('#EXTINF'))).toBe(true);
      expect([...after.slice(0, insertedAt), ...after.slice(insertedAt + 1)]).toEqual(before);
      return;
    }
    case 'F2': {
      const i = segmentIndex!;
      expect(first.diff).toEqual({ field: `segments[${i}].gap`, before: true, after: false });
      sortedEq(changed, [`recipe.segments[${i}].gap`, `playlist.segments[${i}].gap`, 'playlistText']);
      // Exactly one `#EXT-X-GAP` line is removed, the one that belongs to segment i; the file is still there.
      expect(after).toHaveLength(before.length - 1);
      const removedAt = before.findIndex((l, n) => l !== after[n]);
      expect(before[removedAt]).toBe('#EXT-X-GAP');
      expect(removedAt).toBeLessThan(segmentUriLine(before, input.playlist.segments[i]!.uri));
      expect([...before.slice(0, removedAt), ...before.slice(removedAt + 1)]).toEqual(after);
      expect(out.mediaSegments[i]).not.toBeNull();
      return;
    }
    case 'F4': {
      const i = segmentIndex!;
      expect(first.diff.field).toBe(`segments[${i}].extinf`);
      expect(isRational(first.diff.before) && isRational(first.diff.after)).toBe(true);
      expect(leafDiff(first.diff.before, first.diff.after)).not.toEqual([]);
      const targetDurationChanged = input.playlist.targetDuration !== out.playlist.targetDuration;
      sortedEq(changed, [
        `recipe.segments[${i}].extinf`,
        `playlist.segments[${i}].extinf`,
        'playlistText',
        ...(targetDurationChanged ? ['playlist.targetDuration'] : []),
      ]);
      // #EXT-X-TARGETDURATION is derived from the new EXTINF values (see the file comment).
      let maxCeil = 0n;
      for (const s of out.playlist.segments) {
        const ceil = (s.extinf.num + s.extinf.den - 1n) / s.extinf.den;
        if (ceil > maxCeil) maxCeil = ceil;
      }
      expect(out.playlist.targetDuration).toBe(Math.max(1, Number(maxCeil)));
      // Only the targeted #EXTINF line, plus the derived #EXT-X-TARGETDURATION line, differ.
      expect(after).toHaveLength(before.length);
      const uriAt = segmentUriLine(after, out.playlist.segments[i]!.uri);
      const extinfAt = after.slice(0, uriAt).map((l) => l.startsWith('#EXTINF')).lastIndexOf(true);
      const differing = after.flatMap((l, n) => (l === before[n] ? [] : [n]));
      expect(differing).toContain(extinfAt);
      for (const n of differing) {
        if (n === extinfAt) continue;
        expect(targetDurationChanged).toBe(true);
        expect(before[n]!.startsWith('#EXT-X-TARGETDURATION:')).toBe(true);
        expect(after[n]!.startsWith('#EXT-X-TARGETDURATION:')).toBe(true);
      }
      expect(differing).toHaveLength(targetDurationChanged ? 2 : 1);
      return;
    }
    case 'F3': {
      expect(first.diff.field).toBe('f3.offset/drift');
      expect(first.diff.after).toEqual({ offset: { num: 0n, den: 1n }, drift: { num: 0n, den: 1n } });
      const audioAt = input.trackTimings.findIndex((t) => t.trackId === F3_AUDIO);
      expect(audioAt).toBeGreaterThanOrEqual(0);
      // Allowed: the recipe skew (offset and drift are the one field), and the audio track's own timing and bytes.
      const allowed = [
        /^recipe\.f3\.(offset|drift)$/,
        /^mediaSegments\[\d+\]$/,
        new RegExp(`^trackTimings\\[${audioAt}\\]\\.(tfdtTicks|quantizationErrors)\\[\\d+\\]$`),
      ];
      expect(changed.length).toBeGreaterThan(0);
      for (const p of changed) expect(allowed.some((re) => re.test(p)), `unexpected change at ${p}`).toBe(true);
      expect(changed.some((p) => /^recipe\.f3\./.test(p))).toBe(true);
      // Same playlist, init, baseShift and video timing (none of them is in the allowed list above).
      expect(out.playlistText).toBe(input.playlistText);
      expect(out.baseShift).toBe(input.baseShift);

      const tfdtIn = input.trackTimings[audioAt]!.tfdtTicks;
      const tfdtOut = out.trackTimings[audioAt]!.tfdtTicks;
      for (let k = 0; k < input.mediaSegments.length; k++) {
        const segChanged = changed.includes(`mediaSegments[${k}]`);
        // A segment is re-serialized exactly when its audio tfdt changes.
        expect(segChanged).toBe(tfdtIn[k] !== tfdtOut[k]);
        if (!segChanged) continue;
        const pin = parseSegment(input, k)!;
        const pout = parseSegment(out, k)!;
        expect(pin.seg.moofs).toHaveLength(1);
        // Parsed structure: only the audio traf's baseMediaDecodeTime differs, plus the per-sample decode and
        // presentation times the parser derives from it. The video traf, sizes, durations, flags and mdat ranges are equal.
        const audioTraf = pout.seg.moofs[0]!.trafs.findIndex((t) => t.trackId === F3_AUDIO);
        expect(audioTraf).toBeGreaterThanOrEqual(0);
        const trafPath = `moofs[0].trafs[${audioTraf}]`;
        const parsedDiff = leafDiff(pin.seg, pout.seg);
        expect(parsedDiff).toContain(`${trafPath}.tfdt.baseMediaDecodeTime`);
        const derived = new RegExp(
          `^${trafPath.replace(/[[\]]/g, '\\$&')}\\.(tfdt\\.baseMediaDecodeTime|truns\\[\\d+\\]\\.samples\\[\\d+\\]\\.(decodeTime|presentationTime))$`,
        );
        for (const p of parsedDiff) expect(derived.test(p), `unexpected parsed change at ${p}`).toBe(true);
        expect(pout.seg.moofs[0]!.trafs[audioTraf]!.tfdt.baseMediaDecodeTime).toBe(tfdtOut[k]);
        // Byte level: same length, and every differing byte lies inside the audio tfdt value field.
        expect(pout.bytes.length).toBe(pin.bytes.length);
        const view = new DataView(pin.bytes.buffer, pin.bytes.byteOffset, pin.bytes.byteLength);
        const tfdtBoxes: number[] = [];
        for (let n = 4; n + 8 <= pin.bytes.length && tfdtBoxes.length <= audioTraf; n++) {
          if (view.getUint32(n, false) === 0x74666474 /* 'tfdt' */) tfdtBoxes.push(n);
        }
        const typeAt = tfdtBoxes[audioTraf]!;
        const width = pin.seg.moofs[0]!.trafs[audioTraf]!.tfdt.version === 1 ? 8 : 4;
        const valueStart = typeAt + 8; // type(4) + version/flags(4)
        for (let n = 0; n < pin.bytes.length; n++) {
          if (pin.bytes[n] !== pout.bytes[n]) {
            expect(n >= valueStart && n < valueStart + width, `byte ${n} outside tfdt value [${valueStart}, ${valueStart + width})`).toBe(true);
          }
        }
      }
      return;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------
function runCase(s: Scenario): void {
  const recipe = recipeOf(s);
  const fault = recipe.faultExperiment;
  const input = graft(recipe);
  const snapshot = structuredClone(input);
  const requested: PatchTarget = 'target' in s && s.target !== undefined ? { segmentIndex: s.target } : {};

  const result = applyCandidatePatch(input, fault, requested);
  if ('kind' in result) throw new Error(`unexpected PatchError: ${JSON.stringify(result)}`);

  // The input is never mutated.
  expect(leafDiff(snapshot, input)).toEqual([]);

  // Exactly one changed field: the structured diff has the single `field` with its before and after values.
  expect(Object.keys(result.diff).sort()).toEqual(['after', 'before', 'field']);
  expect(typeof result.diff.field).toBe('string');

  // Applying the same patch again resolves the same target (a default target becomes explicit).
  const idx = fault === 'F3' ? null : indexOfField(result.diff.field, fault === 'F1' || fault === 'F5' ? 'discontinuity' : fault === 'F2' ? 'gap' : 'extinf');
  if (fault !== 'F3') {
    expect(idx).not.toBeNull();
    if (requested.segmentIndex !== undefined) expect(idx).toBe(requested.segmentIndex);
  }
  const sameTarget: PatchTarget = idx === null ? {} : { segmentIndex: idx };

  const effective = result.output !== input;
  if (effective) {
    // Idempotent: the already patched output comes back unchanged, with a no-op diff on the same field.
    const second = applyCandidatePatch(result.output, fault, sameTarget);
    if ('kind' in second) throw new Error(`unexpected PatchError on re-patch: ${JSON.stringify(second)}`);
    expect(second.output).toBe(result.output);
    expect(second.diff.field).toBe(result.diff.field);
    expect(leafDiff(second.diff.before, second.diff.after)).toEqual([]);
    expect(leafDiff(result.output, second.output)).toEqual([]);

    // The effective diff really changes the field, and nothing else changed (isolation).
    expect(leafDiff(result.diff.before, result.diff.after)).not.toEqual([]);
    expectIsolation(fault, input, result, idx);
    expectMdatMatchesDonor(result.output);
    expect(leafDiff(snapshot, input)).toEqual([]);
  } else {
    // The targeted variable already had its patched value (F2 untagged segment, F4 non-divergent segment,
    // F3 zero skew): the very same output comes back and the diff shows no change.
    expect(leafDiff(result.diff.before, result.diff.after)).toEqual([]);
    expect(leafDiff(snapshot, result.output)).toEqual([]);
    expect(applyCandidatePatch(result.output, fault, sameTarget)).toMatchObject({ output: input });
    expectMdatMatchesDonor(input);
  }
}

describe('Feature: ghost-stream, Property 5: Candidate patch idempotence and isolation', () => {
  it('patching twice equals patching once, and the diff is limited to the one targeted field', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        runCase(scenario);
      }),
      fcParams(NUM_RUNS),
    );
  });
});

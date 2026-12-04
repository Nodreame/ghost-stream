/**
 * Feature: ghost-stream, Property 4: ISO-BMFF parser robustness
 *
 * (a) Valid synthetic fMP4 (1-4 tracks, 1-3 traf/moof, 1-3 trun/traf, tfdt v0 and v1):
 *     parse > serialize > parse is structurally equal (and byte-identical), and the parsed per-track sample
 *     counts and duration sums equal the generator inputs.
 * (b) Truncation at EVERY offset of a valid init/media segment.
 * (c) Mutated box sizes and types (plus single-byte corruption).
 * For (b) and (c) the parser must return a structure or a typed `ParseError` with `offset <= input length`,
 * must perform a number of box reads proportional to the input length, and must not throw.
 *
 * Failure reporting: errors are never swallowed. `fast-check` prints the seed, the replay path and the shrunk
 * counterexample (`verbose` is on). To replay: `FC_SEED=<seed> FC_PATH=<path> pnpm test:pbt`.
 *
 * **Validates: Requirements 27.1, 27.2, 27.3, 27.4, 27.5, 27.6, 1.1, 1.2, 1.5, 1.6, 1.7, 1.8, 2.1, 2.2, 2.3, 2.5**
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  extractMdatPayloads,
  parseInitSegment,
  parseMediaSegment,
  serializeInitSegment,
  serializeMediaSegment,
  type ParsedInit,
  type ParsedSegment,
} from '../../src/isobmff/index.js';
import { buildFmp4, scenarioArb } from '../helpers/fmp4-builder.js';

// ---------------------------------------------------------------------------------------------
// Box-read instrumentation (Requirement 27.5). Every header read in `parse.ts` goes through
// `readChildBoxes`; wrap it and count the reads it performed. On error the reads before the failing one
// are not returned, so the count is bounded by the bytes covered: each box is >= 8 bytes.
// ---------------------------------------------------------------------------------------------
const counter = vi.hoisted(() => ({ reads: 0 }));

vi.mock('../../src/isobmff/box-reader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/isobmff/box-reader.js')>();
  return {
    ...actual,
    readChildBoxes: (...args: Parameters<typeof actual.readChildBoxes>) => {
      const result = actual.readChildBoxes(...args);
      const start = args[1];
      counter.reads += Array.isArray(result) ? result.length : Math.floor((result.offset - start) / 8) + 1;
      return result;
    },
  };
});

/**
 * Reads allowed per 8 input bytes. A box occupies >= 8 bytes, and `parse.ts` re-walks a container
 * at most a few times (nesting check, then the interpreting stage), so a linear bound with this
 * constant holds; a super-linear walk would break it on inputs of a few KB.
 */
const READS_PER_MIN_BOX = 8;

const NUM_RUNS = { roundTrip: 200, truncation: 100, mutation: 300 };
const FC_SEED = process.env['FC_SEED'];
const FC_PATH = process.env['FC_PATH'];

const fcParams = (numRuns: number): fc.Parameters<unknown> => ({
  numRuns,
  verbose: fc.VerbosityLevel.Verbose, // print the shrink path with the seed on failure
  ...(FC_SEED !== undefined ? { seed: Number(FC_SEED) } : {}),
  ...(FC_PATH !== undefined ? { path: FC_PATH } : {}),
});

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

const isError = (v: unknown): v is { kind: 'ParseError'; offset: number; boxType: string | null; message: string } =>
  typeof v === 'object' && v !== null && (v as { kind?: unknown }).kind === 'ParseError';

// ---------------------------------------------------------------------------------------------
// (a) valid input
// ---------------------------------------------------------------------------------------------
describe('Feature: ghost-stream, Property 4: ISO-BMFF parser robustness', () => {
  it('valid segments: parse > serialize > parse is equal; sample counts and duration sums match the generator', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const { init, segment, expected } = buildFmp4(scenario);

        // Init segment (Req 1.1, 2.1-2.3)
        const parsedInit = parseInitSegment(init);
        if (isError(parsedInit)) throw new Error(`init ParseError: ${JSON.stringify(parsedInit)}`);
        expect(parsedInit.tracks).toEqual(expected.tracks);
        const initBytes = serializeInitSegment(parsedInit);
        expect(hex(initBytes)).toBe(hex(init));
        expect(parseInitSegment(initBytes)).toEqual(parsedInit);

        // Media segment (Req 1.2, 1.5, 1.6, 1.7)
        const first = parseMediaSegment(segment, parsedInit);
        if (isError(first)) throw new Error(`media ParseError: ${JSON.stringify(first)}`);

        // Structure in file order
        expect(first.moofs.length).toBe(expected.moofCount);
        expect(first.mdatRanges.length).toBe(expected.mdatCount);
        const parsedTrafs = first.moofs.flatMap((moof, moofIndex) =>
          moof.trafs.map((traf, trafIndex) => ({
            moofIndex,
            trafIndex,
            trackId: traf.trackId,
            tfdtVersion: traf.tfdt.version,
            baseMediaDecodeTime: traf.tfdt.baseMediaDecodeTime,
            trunSampleCounts: traf.truns.map((t) => t.samples.length),
          })),
        );
        expect(parsedTrafs).toEqual(expected.trafs);

        // Per-track sample counts and duration sums (Req 27.3)
        const perTrack = new Map<number, { sampleCount: number; durationSum: bigint }>();
        for (const moof of first.moofs) {
          for (const traf of moof.trafs) {
            const totals = perTrack.get(traf.trackId) ?? { sampleCount: 0, durationSum: 0n };
            for (const trun of traf.truns) {
              expect(trun.sampleCount).toBe(trun.samples.length);
              for (const s of trun.samples) {
                totals.sampleCount += 1;
                totals.durationSum += s.duration;
              }
            }
            perTrack.set(traf.trackId, totals);
          }
        }
        expect(perTrack).toEqual(expected.perTrack);

        // Per-sample timing on both timelines, flags, sizes and absolute mdat byte ranges
        const parsedSamples = first.moofs.flatMap((moof, moofIndex) =>
          moof.trafs.flatMap((traf, trafIndex) =>
            traf.truns.flatMap((trun, trunIndex) =>
              trun.samples.map((s, sampleIndex) => ({
                trackId: traf.trackId,
                moofIndex,
                trafIndex,
                trunIndex,
                sampleIndex,
                decodeTime: s.decodeTime,
                presentationTime: s.presentationTime,
                duration: s.duration,
                size: s.size,
                flags: s.flags,
                compositionOffset: s.compositionOffset,
                byteRange: s.mdatByteRange,
              })),
            ),
          ),
        );
        expect(parsedSamples).toEqual(expected.samples);

        // Round trip (Req 2.1-2.3, 2.5): equal structure, and byte-identical output
        const out = serializeMediaSegment(first, extractMdatPayloads(first, segment), { init: parsedInit });
        expect(hex(out)).toBe(hex(segment));
        const second = parseMediaSegment(out, parsedInit);
        if (isError(second)) throw new Error(`re-parse ParseError: ${JSON.stringify(second)}`);
        expect(second).toEqual(first);
      }),
      fcParams(NUM_RUNS.roundTrip),
    );
  });

  // -------------------------------------------------------------------------------------------
  // (b) + (c) hostile input
  // -------------------------------------------------------------------------------------------

  /** Run all three entry points on `bytes` and assert the robustness contract for each. */
  function assertRobust(bytes: Uint8Array, init: ParsedInit): void {
    const len = bytes.length;
    const runs: Array<[string, () => unknown]> = [
      ['parseInitSegment', () => parseInitSegment(bytes)],
      ['parseMediaSegment(no init)', () => parseMediaSegment(bytes)],
      ['parseMediaSegment(init)', () => parseMediaSegment(bytes, init)],
    ];
    for (const [name, run] of runs) {
      counter.reads = 0;
      let result: unknown;
      try {
        result = run();
      } catch (cause) {
        // Requirement 27.5: no untyped exception. Rethrow with context so fast-check reports it.
        throw new Error(`${name} threw on a ${len}-byte input: ${String(cause)}`, { cause });
      }

      // Bounded work (Requirement 27.5)
      const budget = READS_PER_MIN_BOX * (Math.floor(len / 8) + 1);
      expect(counter.reads, `${name}: ${counter.reads} box reads for ${len} bytes`).toBeLessThanOrEqual(budget);

      // Structure or typed ParseError (Requirement 27.4)
      expect(typeof result === 'object' && result !== null, `${name}: result is an object`).toBe(true);
      if (isError(result)) {
        expect(Number.isInteger(result.offset), `${name}: offset is an integer`).toBe(true);
        expect(result.offset, `${name}: offset >= 0`).toBeGreaterThanOrEqual(0);
        expect(result.offset, `${name}: offset ${result.offset} <= input length ${len}`).toBeLessThanOrEqual(len);
        expect(result.boxType === null || typeof result.boxType === 'string').toBe(true);
        expect(typeof result.message).toBe('string');
      } else if (name === 'parseInitSegment') {
        expect(Array.isArray((result as ParsedInit).tracks)).toBe(true);
      } else {
        // Every sample range of an accepted segment lies inside the input.
        for (const moof of (result as ParsedSegment).moofs) {
          for (const traf of moof.trafs) {
            for (const trun of traf.truns) {
              for (const s of trun.samples) {
                expect(s.mdatByteRange.start).toBeGreaterThanOrEqual(0);
                expect(s.mdatByteRange.start).toBeLessThanOrEqual(s.mdatByteRange.end);
                expect(s.mdatByteRange.end).toBeLessThanOrEqual(len);
              }
            }
          }
        }
      }
    }
  }

  it('truncation at every offset yields a structure or a typed ParseError, with bounded reads and no throw', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const { init, segment } = buildFmp4(scenario);
        const parsedInit = parseInitSegment(init);
        if (isError(parsedInit)) throw new Error(`init ParseError: ${JSON.stringify(parsedInit)}`);
        for (const full of [init, segment]) {
          for (let cut = 0; cut <= full.length; cut++) {
            assertRobust(full.slice(0, cut), parsedInit);
          }
        }
        // The untruncated inputs are valid and must be accepted by their own entry point.
        expect(isError(parseInitSegment(init))).toBe(false);
        expect(isError(parseMediaSegment(segment, parsedInit))).toBe(false);
      }),
      fcParams(NUM_RUNS.truncation),
    );
  });

  // ---- mutation ---------------------------------------------------------------------------

  type SizeEdit =
    | { tag: 'absolute'; value: number }
    | { tag: 'delta'; delta: number };
  type Mutation =
    | { kind: 'size'; pick: number; edit: SizeEdit }
    | { kind: 'type'; pick: number; fourcc: number[] }
    | { kind: 'byte'; pick: number; value: number };

  const KNOWN_TYPES = [
    'ftyp', 'moov', 'trak', 'mdia', 'mdhd', 'tkhd', 'mvex', 'trex', 'moof', 'mfhd', 'traf',
    'tfhd', 'tfdt', 'trun', 'mdat', 'free', 'styp', 'uuid', 'minf', 'stbl', 'sinf',
  ];

  const mutationArb: fc.Arbitrary<Mutation> = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant<'size'>('size'),
        pick: fc.nat(),
        edit: fc.oneof(
          fc
            .constantFrom(0, 1, 7, 8, 9, 15, 16, 0x7fffffff, 0x80000000, 0xffffffff)
            .map((value): SizeEdit => ({ tag: 'absolute', value })),
          fc.integer({ min: 0, max: 0xffffffff }).map((value): SizeEdit => ({ tag: 'absolute', value })),
          fc.integer({ min: -64, max: 64 }).map((delta): SizeEdit => ({ tag: 'delta', delta })),
        ),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant<'type'>('type'),
        pick: fc.nat(),
        fourcc: fc.oneof(
          fc.constantFrom(...KNOWN_TYPES).map((t) => Array.from(t, (c) => c.charCodeAt(0))),
          fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 4, maxLength: 4 }),
        ),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant<'byte'>('byte'),
        pick: fc.nat(),
        value: fc.integer({ min: 0, max: 255 }),
      }),
    },
  );

  /** Independent box walker over VALID generated bytes (does not use the parser under test). */
  function listBoxes(bytes: Uint8Array): Array<{ offset: number; size: number }> {
    const containers = new Set(['moov', 'trak', 'mdia', 'mvex', 'moof', 'traf']);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const found: Array<{ offset: number; size: number }> = [];
    const walk = (start: number, end: number): void => {
      let at = start;
      while (at + 8 <= end) {
        const size32 = view.getUint32(at);
        const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
        const header = size32 === 1 ? 16 : 8;
        const size = size32 === 1 ? Number(view.getBigUint64(at + 8)) : size32 === 0 ? end - at : size32;
        found.push({ offset: at, size });
        if (containers.has(type)) walk(at + header, at + size);
        at += size;
      }
    };
    walk(0, bytes.length);
    return found;
  }

  function mutate(valid: Uint8Array, mutations: readonly Mutation[]): Uint8Array {
    const boxes = listBoxes(valid);
    const out = valid.slice();
    const view = new DataView(out.buffer);
    for (const m of mutations) {
      if (m.kind === 'byte') {
        if (out.length > 0) out[m.pick % out.length] = m.value;
        continue;
      }
      const target = boxes[m.pick % boxes.length]!;
      if (m.kind === 'size') {
        const value = m.edit.tag === 'absolute' ? m.edit.value : (target.size + m.edit.delta) >>> 0;
        view.setUint32(target.offset, value);
      } else {
        out.set(m.fourcc, target.offset + 4);
      }
    }
    return out;
  }

  it('mutated box sizes and types yield a structure or a typed ParseError, with bounded reads and no throw', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        fc.array(mutationArb, { minLength: 1, maxLength: 4 }),
        fc.constantFrom<'init' | 'media'>('init', 'media'),
        (scenario, mutations, target) => {
          const { init, segment } = buildFmp4(scenario);
          const parsedInit = parseInitSegment(init);
          if (isError(parsedInit)) throw new Error(`init ParseError: ${JSON.stringify(parsedInit)}`);
          assertRobust(mutate(target === 'init' ? init : segment, mutations), parsedInit);
        },
      ),
      fcParams(NUM_RUNS.mutation),
    );
  });
});

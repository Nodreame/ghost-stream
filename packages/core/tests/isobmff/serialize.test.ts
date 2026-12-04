import { describe, expect, it } from 'vitest';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
  serializeInitSegment,
  serializeMediaSegment,
  TRUN_SAMPLE_DURATION,
  type ParsedInit,
  type ParsedSegment,
} from '../../src/isobmff/index.js';
import { loadDonorFixtures, type FixtureAsset } from '../helpers/donors.js';

// ---- helpers ---------------------------------------------------------------------------------

function mustInit(bytes: Uint8Array): ParsedInit {
  const r = parseInitSegment(bytes);
  if (isParseError(r)) throw new Error(`init ParseError: ${r.message}`);
  return r;
}
function mustSeg(bytes: Uint8Array, init?: ParsedInit): ParsedSegment {
  const r = parseMediaSegment(bytes, init);
  if (isParseError(r)) throw new Error(`segment ParseError: ${r.message}`);
  return r;
}

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u64 = (n: bigint): number[] => {
  const out: number[] = [];
  for (let s = 56n; s >= 0n; s -= 8n) out.push(Number((n >> s) & 0xffn));
  return out;
};
const box = (type: string, ...parts: number[][]): number[] => {
  const payload = parts.flat();
  return [...u32(8 + payload.length), ...[...type].map((c) => c.charCodeAt(0)), ...payload];
};
const fullBox = (type: string, version: number, flags: number, ...parts: number[][]): number[] =>
  box(type, [version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff], ...parts);

/** One-track synthetic segment: styp(unknown) + moof[mfhd, traf[tfhd, tfdt, unknown 'zzzz', trun]] + free + mdat. */
function syntheticSegment(opts: {
  tfdtVersion: 0 | 1;
  tfdtValue: bigint;
  mdatMode?: 'normal' | 'toEnd' | 'large';
  samples?: number;
}): Uint8Array {
  const n = opts.samples ?? 3;
  const payload = Array.from({ length: n * 4 }, (_, i) => (i * 7 + 1) & 0xff);
  // trun flags: data_offset | duration | size
  const trunFlags = 0x1 | 0x100 | 0x200;
  const buildMoof = (dataOffset: number): number[] =>
    box(
      'moof',
      fullBox('mfhd', 0, 0, u32(1)),
      box(
        'traf',
        fullBox('tfhd', 0, 0x20000, u32(1)),
        fullBox('tfdt', opts.tfdtVersion, 0, opts.tfdtVersion === 1 ? u64(opts.tfdtValue) : u32(Number(opts.tfdtValue))),
        box('zzzz', [1, 2, 3, 4, 5]),
        fullBox(
          'trun',
          0,
          trunFlags,
          u32(n),
          u32(dataOffset >>> 0),
          ...Array.from({ length: n }, () => [...u32(1000), ...u32(4)]),
        ),
      ),
    );
  const styp = box('styp', [..."msdh"].map((c) => c.charCodeAt(0)), u32(0));
  const free = box('free', [9, 9, 9]);
  const moofLen = buildMoof(0).length;
  const mode = opts.mdatMode ?? 'normal';
  const mdatHeader =
    mode === 'large'
      ? [...u32(1), ...[..."mdat"].map((c) => c.charCodeAt(0)), ...u64(BigInt(16 + payload.length))]
      : mode === 'toEnd'
        ? [...u32(0), ...[..."mdat"].map((c) => c.charCodeAt(0))]
        : [...u32(8 + payload.length), ...[..."mdat"].map((c) => c.charCodeAt(0))];
  return new Uint8Array([...styp, ...buildMoof(moofLen + mdatHeader.length), ...free, ...mdatHeader, ...payload]);
}

// ---- byte identity on every donor / sample file ----------------------------------------------

describe('byte-identical round trip (Requirements 2.1, 2.3, 2.5)', () => {
  const fixtures = loadDonorFixtures();
  const assets: FixtureAsset[] = [...Object.values(fixtures.donors), ...Object.values(fixtures.samples)];
  it('has the three expected fixtures', () => {
    expect(assets.map((a) => a.id).sort()).toEqual(
      ['donor-av-beat', 'donor-video-2s', 'sample-confidential-board'].sort(),
    );
  });

  for (const asset of assets) {
    it(`${asset.id}: init and every segment re-serialize to identical bytes`, () => {
      const init = mustInit(asset.initBytes);
      expect(serializeInitSegment(init)).toEqual(asset.initBytes);
      expect(asset.segments.length).toBeGreaterThan(0);
      for (const seg of asset.segments) {
        const parsed = mustSeg(seg, init);
        const out = serializeMediaSegment(parsed, extractMdatPayloads(parsed, seg), { init });
        expect(out.length).toBe(seg.length);
        expect(Buffer.from(out).equals(Buffer.from(seg))).toBe(true);
        // Requirement 2.2: parse > serialize > parse is structurally equal.
        expect(mustSeg(out, init)).toEqual(parsed);
      }
    });
  }

  it('does not mutate its input', () => {
    const asset = fixtures.donors['donor-video-2s']!;
    const init = mustInit(asset.initBytes);
    const parsed = mustSeg(asset.segments[0]!, init);
    const before = structuredClone(parsed);
    serializeMediaSegment(parsed, extractMdatPayloads(parsed, asset.segments[0]!), { init });
    expect(parsed).toEqual(before);
  });
});

describe('synthetic segments: unknown boxes and size encodings', () => {
  for (const mdatMode of ['normal', 'toEnd', 'large'] as const) {
    it(`round-trips unknown boxes with a '${mdatMode}' mdat`, () => {
      const bytes = syntheticSegment({ tfdtVersion: 0, tfdtValue: 90000n, mdatMode });
      const parsed = mustSeg(bytes);
      const out = serializeMediaSegment(parsed, extractMdatPayloads(parsed, bytes));
      expect(Buffer.from(out).equals(Buffer.from(bytes))).toBe(true);
    });
  }
});

// ---- tfdt version rule (Requirement 2.4) -----------------------------------------------------

describe('tfdt version rule (Requirement 2.4)', () => {
  const rewrite = (bytes: Uint8Array, value: bigint): { out: Uint8Array; parsed: ParsedSegment } => {
    const parsed = mustSeg(bytes);
    const payloads = extractMdatPayloads(parsed, bytes);
    parsed.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime = value;
    const out = serializeMediaSegment(parsed, payloads);
    return { out, parsed: mustSeg(out) };
  };

  it('keeps v0 for values that fit in 32 bits', () => {
    const { parsed } = rewrite(syntheticSegment({ tfdtVersion: 0, tfdtValue: 1n }), 0xffffffffn);
    expect(parsed.moofs[0]!.trafs[0]!.tfdt).toMatchObject({ version: 0, baseMediaDecodeTime: 0xffffffffn });
  });

  it('keeps v1 for small values when the original was v1', () => {
    const { parsed } = rewrite(syntheticSegment({ tfdtVersion: 1, tfdtValue: 5n }), 7n);
    expect(parsed.moofs[0]!.trafs[0]!.tfdt).toMatchObject({ version: 1, baseMediaDecodeTime: 7n });
  });

  it('promotes v0 to v1 above 2^32 - 1 and round-trips 2^64 - 1 exactly', () => {
    for (const value of [0x100000000n, (1n << 63n) + 12345n, (1n << 64n) - 1n]) {
      const { parsed } = rewrite(syntheticSegment({ tfdtVersion: 0, tfdtValue: 1n }), value);
      expect(parsed.moofs[0]!.trafs[0]!.tfdt).toMatchObject({ version: 1, baseMediaDecodeTime: value });
    }
  });

  it('rejects values outside [0, 2^64 - 1] with a RangeError', () => {
    const bytes = syntheticSegment({ tfdtVersion: 1, tfdtValue: 1n });
    const parsed = mustSeg(bytes);
    parsed.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime = 1n << 64n;
    expect(() => serializeMediaSegment(parsed, extractMdatPayloads(parsed, bytes))).toThrow(RangeError);
  });
});

// ---- data offsets are recomputed (Grafter editing contract) ----------------------------------

/** The bytes of every sample, per traf/trun, in order. */
function sampleBytes(seg: ParsedSegment, bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const moof of seg.moofs)
    for (const traf of moof.trafs)
      for (const trun of traf.truns)
        for (const s of trun.samples) out.push(bytes.slice(s.mdatByteRange.start, s.mdatByteRange.end));
  return out;
}

describe('data_offset recomputation when the moof size changes', () => {
  const fixtures = loadDonorFixtures();
  const assets = [fixtures.donors['donor-video-2s']!, fixtures.donors['donor-av-beat']!];

  for (const asset of assets) {
    it(`${asset.id}: tfdt v0 -> v1 and edited durations keep every sample pointing at its own bytes`, () => {
      const init = mustInit(asset.initBytes);
      for (const seg of asset.segments) {
        const parsed = mustSeg(seg, init);
        const payloads = extractMdatPayloads(parsed, seg);
        const originalSamples = sampleBytes(parsed, seg);

        const edited = structuredClone(parsed);
        for (const moof of edited.moofs) {
          for (const traf of moof.trafs) {
            traf.tfdt.baseMediaDecodeTime = 0x1_0000_0000n + traf.tfdt.baseMediaDecodeTime; // forces v1 (+4 bytes)
            for (const trun of traf.truns) for (const s of trun.samples) s.duration += 3n; // may force 0x100
          }
        }
        const out = serializeMediaSegment(edited, payloads, { init });
        expect(out.length).toBeGreaterThan(seg.length);

        const reparsed = mustSeg(out, init);
        // Sample bytes are untouched and found through the recomputed offsets.
        expect(sampleBytes(reparsed, out)).toEqual(originalSamples);
        // Timing edits took effect.
        for (let m = 0; m < parsed.moofs.length; m++) {
          for (let t = 0; t < parsed.moofs[m]!.trafs.length; t++) {
            const a = parsed.moofs[m]!.trafs[t]!;
            const b = reparsed.moofs[m]!.trafs[t]!;
            expect(b.tfdt.version).toBe(1);
            expect(b.tfdt.baseMediaDecodeTime).toBe(a.tfdt.baseMediaDecodeTime + 0x1_0000_0000n);
            const da = a.truns.flatMap((r) => r.samples.map((s) => s.duration));
            const db = b.truns.flatMap((r) => r.samples.map((s) => s.duration));
            expect(db).toEqual(da.map((d) => d + 3n));
          }
        }
      }
    });
  }

  it('promotes an edited duration to explicit per-sample durations when trun carried none', () => {
    // tfhd default-duration only, no 0x100 in trun.
    const mk = (dataOffset: number): number[] =>
      box(
        'moof',
        box(
          'traf',
          fullBox('tfhd', 0, 0x20000 | 0x8, u32(1), u32(1000)),
          fullBox('tfdt', 0, 0, u32(0)),
          fullBox('trun', 0, 0x1 | 0x200, u32(2), u32(dataOffset), u32(4), u32(4)),
        ),
      );
    const payload = [1, 2, 3, 4, 5, 6, 7, 8];
    const moofLen = mk(0).length;
    const bytes = new Uint8Array([...mk(moofLen + 8), ...u32(8 + payload.length), ...[..."mdat"].map((c) => c.charCodeAt(0)), ...payload]);
    const parsed = mustSeg(bytes);
    const trunBox = parsed.moofs[0]!.trafs[0]!.truns[0]!;
    expect(trunBox.flags & TRUN_SAMPLE_DURATION).toBe(0);
    trunBox.samples[1]!.duration = 1234n;
    const out = serializeMediaSegment(parsed, extractMdatPayloads(parsed, bytes));
    const reparsed = mustSeg(out);
    expect(reparsed.moofs[0]!.trafs[0]!.truns[0]!.samples.map((s) => s.duration)).toEqual([1000n, 1234n]);
    expect(sampleBytes(reparsed, out)).toEqual(sampleBytes(parsed, bytes));
  });
});

describe('contract checks', () => {
  it('throws a RangeError when the payload count does not match the mdat count', () => {
    const bytes = syntheticSegment({ tfdtVersion: 0, tfdtValue: 0n });
    const parsed = mustSeg(bytes);
    expect(() => serializeMediaSegment(parsed, [])).toThrow(RangeError);
  });
});

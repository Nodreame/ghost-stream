import { describe, expect, it } from 'vitest';
import {
  isParseError,
  parseInitSegment,
  parseMediaSegment,
  type ParsedInit,
  type ParsedSegment,
} from '../../src/isobmff/index.js';
import { loadDonorFixtures } from '../helpers/donors.js';

// ---- tiny box builders -----------------------------------------------------------------------

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const i32 = (n: number): number[] => u32(n >>> 0);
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

const tfdt = (version: 0 | 1, value: bigint) =>
  fullBox('tfdt', version, 0, version === 1 ? u64(value) : u32(Number(value)));

interface SampleSpec { d?: number; s?: number; f?: number; c?: number }
function trun(
  version: 0 | 1,
  flags: number,
  samples: SampleSpec[],
  opts: { dataOffset?: number; firstFlags?: number } = {},
): number[] {
  const fields: number[][] = [u32(samples.length)];
  if (flags & 0x1) fields.push(i32(opts.dataOffset ?? 0));
  if (flags & 0x4) fields.push(u32(opts.firstFlags ?? 0));
  for (const x of samples) {
    if (flags & 0x100) fields.push(u32(x.d ?? 0));
    if (flags & 0x200) fields.push(u32(x.s ?? 0));
    if (flags & 0x400) fields.push(u32(x.f ?? 0));
    if (flags & 0x800) fields.push(i32(x.c ?? 0));
  }
  return fullBox('trun', version, flags, ...fields);
}

function tfhd(trackId: number, flags: number, d: { dur?: number; size?: number; flags?: number } = {}): number[] {
  const f: number[][] = [u32(trackId)];
  if (flags & 0x8) f.push(u32(d.dur ?? 0));
  if (flags & 0x10) f.push(u32(d.size ?? 0));
  if (flags & 0x20) f.push(u32(d.flags ?? 0));
  return fullBox('tfhd', 0, flags, ...f);
}

function initWith(tracks: Array<{ id: number; timescale: number; dur: number; size: number; flags: number }>): Uint8Array {
  const traks = tracks.map((t) =>
    box(
      'trak',
      fullBox('tkhd', 0, 7, u32(0), u32(0), u32(t.id), new Array(68).fill(0)),
      box('mdia', fullBox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(0), [0, 0, 0, 0])),
    ),
  );
  const trexes = tracks.map((t) =>
    fullBox('trex', 0, 0, u32(t.id), u32(1), u32(t.dur), u32(t.size), u32(t.flags)),
  );
  return new Uint8Array([
    ...box('ftyp', [...'iso5'].map((c) => c.charCodeAt(0)), u32(0)),
    ...box('moov', fullBox('mvhd', 0, 0, new Array(96).fill(0)), ...traks, box('mvex', ...trexes)),
  ]);
}

const mustParse = <T>(v: T | { kind: 'ParseError'; message: string }): T => {
  if (isParseError(v)) throw new Error(`unexpected ParseError: ${v.message}`);
  return v as T;
};

// ---- init segment ----------------------------------------------------------------------------

describe('parseInitSegment', () => {
  it('returns track ID, mdhd timescale and trex defaults per track, in trak order', () => {
    const init = mustParse(
      parseInitSegment(
        initWith([
          { id: 1, timescale: 90000, dur: 3600, size: 7, flags: 0x01010000 },
          { id: 2, timescale: 48000, dur: 1024, size: 9, flags: 0x02000000 },
        ]),
      ),
    );
    expect(init.tracks).toEqual([
      { trackId: 1, mdhdTimescale: 90000, trexDefaults: { defaultSampleDuration: 3600n, defaultSampleSize: 7, defaultSampleFlags: 0x01010000 } },
      { trackId: 2, mdhdTimescale: 48000, trexDefaults: { defaultSampleDuration: 1024n, defaultSampleSize: 9, defaultSampleFlags: 0x02000000 } },
    ]);
    expect(init.rawBoxes.map((b) => b.type)).toEqual(['ftyp', 'moov']);
  });

  it('parses every donor and sample init segment', () => {
    const { donors, samples } = loadDonorFixtures();
    const ts = (a: { initBytes: Uint8Array }) => mustParse(parseInitSegment(a.initBytes)).tracks.map((t) => t.mdhdTimescale);
    expect(ts(donors['donor-video-2s']!)).toEqual([1000]);
    expect(ts(donors['donor-av-beat']!)).toEqual([90000, 48000]);
    expect(ts(samples['sample-confidential-board']!)).toEqual([90000]);
    // raw top-level boxes re-concatenate to the input (what the serializer will rely on)
    const a = donors['donor-av-beat']!;
    const init = mustParse(parseInitSegment(a.initBytes));
    expect(Buffer.concat(init.rawBoxes.map((b) => b.bytes))).toEqual(Buffer.from(a.initBytes));
  });

  it('returns ParseError when moov, mvex or a trex is missing', () => {
    const noMoov = new Uint8Array(box('ftyp', [0, 0, 0, 0]));
    expect(parseInitSegment(noMoov)).toMatchObject({ kind: 'ParseError' });
    const noMvex = new Uint8Array(box('moov', fullBox('mvhd', 0, 0, new Array(96).fill(0))));
    expect(parseInitSegment(noMvex)).toMatchObject({ kind: 'ParseError', boxType: 'moov', offset: 0 });
  });

  it('enforces the 16-level nesting cap with the offending offset', () => {
    const nest = (n: number): number[] => (n === 0 ? [] : box('edts', nest(n - 1)));
    const ok = new Uint8Array(box('moov', nest(15))); // depth 16
    expect(parseInitSegment(ok)).toMatchObject({ kind: 'ParseError', message: expect.stringContaining('mvex') });
    const tooDeep = new Uint8Array(box('moov', nest(16))); // depth 17
    const err = parseInitSegment(tooDeep);
    expect(err).toMatchObject({ kind: 'ParseError', offset: 8 + 8 * 15 });
  });

  it('returns ParseError for a box that declares more bytes than remain', () => {
    const bytes = initWith([{ id: 1, timescale: 1000, dur: 1, size: 1, flags: 0 }]);
    const err = parseInitSegment(bytes.subarray(0, bytes.length - 3));
    expect(err).toMatchObject({ kind: 'ParseError', boxType: 'moov' });
    expect((err as { offset: number }).offset).toBeLessThanOrEqual(bytes.length);
  });
});

// ---- tfdt ------------------------------------------------------------------------------------

function singleTrafSegment(tfdtBox: number[]): Uint8Array {
  const traf = box('traf', tfhd(1, 0x20000 | 0x8 | 0x10, { dur: 10, size: 2 }), tfdtBox, trun(0, 0x1, [{}, {}], { dataOffset: 0 }));
  const moofLen = 8 + box('mfhd', [0, 0, 0, 0, 0, 0, 0, 1]).length + traf.length;
  const fixed = box('traf', tfhd(1, 0x20000 | 0x8 | 0x10, { dur: 10, size: 2 }), tfdtBox, trun(0, 0x1, [{}, {}], { dataOffset: moofLen + 8 }));
  return new Uint8Array([...box('moof', box('mfhd', [0, 0, 0, 0, 0, 0, 0, 1]), fixed), ...box('mdat', [1, 2, 3, 4])]);
}

describe('tfdt decoding', () => {
  it.each([
    [0 as const, 0n],
    [0 as const, 0xffffffffn],
    [1 as const, 0xffffffffn + 1n],
    [1 as const, 2n ** 53n + 1n],
    [1 as const, 2n ** 64n - 1n],
  ])('v%i value %s is exact as a BigInt', (version, value) => {
    const seg = mustParse(parseMediaSegment(singleTrafSegment(tfdt(version, value))));
    const traf = seg.moofs[0]!.trafs[0]!;
    expect(traf.tfdt).toEqual({ version, baseMediaDecodeTime: value, flags: 0 });
    // raw ticks: no zero-normalization, decode timeline continues from the tfdt value
    expect(traf.truns[0]!.samples.map((s) => s.decodeTime)).toEqual([value, value + 10n]);
  });
});

// ---- trun resolution -------------------------------------------------------------------------

describe('trun sample resolution', () => {
  const init = initWith([{ id: 1, timescale: 1000, dur: 40, size: 3, flags: 0xaa }]);
  const parsedInit = mustParse(parseInitSegment(init));

  function seg(trafBytes: number[][], payload: number[]): Uint8Array {
    const mfhd = box('mfhd', [0, 0, 0, 0, 0, 0, 0, 1]);
    return new Uint8Array([...box('moof', mfhd, ...trafBytes), ...box('mdat', payload)]);
  }

  it('uses per-sample, then tfhd, then trex values and exposes decode and presentation time', () => {
    // moof = 8 + mfhd(16) + traf; compute data offset after building once with a placeholder.
    const build = (off: number) =>
      box('traf', tfhd(1, 0x20000 | 0x8, { dur: 25 }), tfdt(1, 1000n), trun(1, 0x1 | 0x4 | 0x200 | 0x800, [{ s: 2, c: 50 }, { s: 3, c: -20 }], { dataOffset: off, firstFlags: 0x77 }));
    const off = 8 + 16 + build(0).length + 8;
    const bytes = seg([build(off)], [1, 2, 3, 4, 5]);
    const parsed = mustParse(parseMediaSegment(bytes, parsedInit));
    const [a, b] = parsed.moofs[0]!.trafs[0]!.truns[0]!.samples;
    expect(a).toMatchObject({ decodeTime: 1000n, presentationTime: 1050n, duration: 25n, size: 2, flags: 0x77, compositionOffset: 50n });
    expect(b).toMatchObject({ decodeTime: 1025n, presentationTime: 1005n, duration: 25n, size: 3, flags: 0xaa, compositionOffset: -20n });
    expect(a!.mdatByteRange).toEqual({ start: off, end: off + 2 });
    expect(b!.mdatByteRange).toEqual({ start: off + 2, end: off + 5 });
    expect(parsed.mdatRanges[0]).toMatchObject({ start: off, end: off + 5, headerSize: 8, sizeMode: 'normal' });
  });

  it('treats trun v0 composition offsets as unsigned', () => {
    const build = (off: number) =>
      box('traf', tfhd(1, 0x20000), tfdt(0, 0n), trun(0, 0x1 | 0x100 | 0x200 | 0x400 | 0x800, [{ d: 1, s: 1, f: 5, c: 0xfffffff0 | 0 }], { dataOffset: off }));
    const off = 8 + 16 + build(0).length + 8;
    const parsed = mustParse(parseMediaSegment(seg([build(off)], [9]), parsedInit));
    expect(parsed.moofs[0]!.trafs[0]!.truns[0]!.samples[0]!.compositionOffset).toBe(0xfffffff0n);
  });

  it('keeps multiple traf and multiple trun with correct byte ranges, in file order', () => {
    const build = (o1: number, o2: number, o3: number) => [
      box('traf', tfhd(1, 0x20000 | 0x8 | 0x10, { dur: 10, size: 1 }), tfdt(0, 100n), trun(0, 0x1, [{}, {}], { dataOffset: o1 }), box('free', [0xde, 0xad]), trun(0, 0x1 | 0x200, [{ s: 3 }], { dataOffset: o2 })),
      box('traf', tfhd(2, 0x20000 | 0x8 | 0x10, { dur: 20, size: 1 }), tfdt(0, 7n), trun(0, 0x1, [{}], { dataOffset: o3 })),
    ];
    const moofLen = (t: number[][]) => 8 + 16 + t.reduce((n, x) => n + x.length, 0);
    const hdr = moofLen(build(0, 0, 0)) + 8;
    const parsed = mustParse(parseMediaSegment(seg(build(hdr, hdr + 2, hdr + 5), [1, 2, 3, 4, 5, 6]), parsedInit));
    const [t1, t2] = parsed.moofs[0]!.trafs;
    expect(t1!.truns).toHaveLength(2);
    expect(t1!.children.map((c) => (c.kind === 'raw' ? c.box.type : c.kind))).toEqual(['tfhd', 'tfdt', 'trun', 'free', 'trun']);
    expect(t1!.truns[0]!.samples.map((s) => s.decodeTime)).toEqual([100n, 110n]);
    expect(t1!.truns[1]!.samples[0]).toMatchObject({ decodeTime: 120n, duration: 10n, size: 3 }); // decode timeline continues
    expect(t1!.truns[1]!.samples[0]!.mdatByteRange).toEqual({ start: hdr + 2, end: hdr + 5 });
    expect(t2).toMatchObject({ trackId: 2 });
    expect(t2!.truns[0]!.samples[0]).toMatchObject({ decodeTime: 7n, duration: 20n });
    expect(t2!.truns[0]!.samples[0]!.mdatByteRange).toEqual({ start: hdr + 5, end: hdr + 6 });
  });

  it('keeps unknown boxes as RawBox at moof and top level, preserving order', () => {
    const build = (off: number) => box('traf', tfhd(1, 0x20000 | 0x8 | 0x10, { dur: 1, size: 1 }), tfdt(0, 0n), trun(0, 0x1, [{}], { dataOffset: off }));
    const styp = box('styp', [...'msdh'].map((c) => c.charCodeAt(0)), u32(0));
    const unk = box('xxxx', [1, 2, 3]);
    const mfhd = box('mfhd', [0, 0, 0, 0, 0, 0, 0, 1]);
    const off = 8 + mfhd.length + unk.length + build(0).length + 8; // relative to the moof start
    const bytes = new Uint8Array([...styp, ...box('moof', mfhd, unk, build(off)), ...box('mdat', [7]), ...box('free', [0])]);
    const parsed = mustParse(parseMediaSegment(bytes));
    expect(parsed.layout.map((l) => (l.kind === 'raw' ? l.box.type : l.kind))).toEqual(['styp', 'moof', 'mdat', 'free']);
    expect(parsed.rawBoxes.map((b) => b.type)).toEqual(['styp', 'free']);
    expect(Array.from(parsed.rawBoxes[0]!.bytes)).toEqual(styp);
    const moofKids = parsed.moofs[0]!.children.map((c) => (c.kind === 'raw' ? c.box.type : c.kind));
    expect(moofKids).toEqual(['mfhd', 'xxxx', 'traf']);
  });

  it('returns ParseError when a duration cannot be resolved without trex defaults', () => {
    const build = (off: number) => box('traf', tfhd(1, 0x20000), tfdt(0, 0n), trun(0, 0x1 | 0x200, [{ s: 1 }], { dataOffset: off }));
    const bytes = seg([build(8 + 16 + build(0).length + 8)], [1]);
    expect(parseMediaSegment(bytes)).toMatchObject({ kind: 'ParseError', boxType: 'trun' });
    expect(isParseError(parseMediaSegment(bytes, parsedInit))).toBe(false);
  });

  it('returns ParseError when sample data lies outside the input', () => {
    const build = (off: number) => box('traf', tfhd(1, 0x20000 | 0x8 | 0x10, { dur: 1, size: 100 }), tfdt(0, 0n), trun(0, 0x1, [{}], { dataOffset: off }));
    const bytes = seg([build(8 + 16 + build(0).length + 8)], [1]);
    const err = parseMediaSegment(bytes);
    expect(err).toMatchObject({ kind: 'ParseError', boxType: 'trun' });
    expect((err as { offset: number }).offset).toBeLessThanOrEqual(bytes.length);
  });
});

// ---- structural errors -----------------------------------------------------------------------

describe('parseMediaSegment errors', () => {
  const traf = (...kids: number[][]) => new Uint8Array(box('moof', box('traf', ...kids)));

  it('reports a missing required child with the traf offset', () => {
    const missingTfdt = traf(tfhd(1, 0x8), trun(0, 0, []));
    expect(parseMediaSegment(missingTfdt)).toMatchObject({ kind: 'ParseError', boxType: 'traf', offset: 8 });
    const missingTrun = traf(tfhd(1, 0x8), tfdt(0, 0n));
    expect(parseMediaSegment(missingTrun)).toMatchObject({ kind: 'ParseError', boxType: 'traf', offset: 8 });
  });

  it('reports an input with no moof', () => {
    expect(parseMediaSegment(new Uint8Array(box('mdat', [1])))).toMatchObject({ kind: 'ParseError' });
    expect(parseMediaSegment(new Uint8Array(0))).toMatchObject({ kind: 'ParseError', offset: 0 });
  });

  it('never throws on any truncation of a real segment and keeps offsets in range', () => {
    const real = loadDonorFixtures().donors['donor-av-beat']!.segments[0]!;
    for (let len = 0; len < real.length; len += 61) {
      const r = parseMediaSegment(real.subarray(0, len));
      if (isParseError(r)) expect(r.offset).toBeLessThanOrEqual(len);
    }
  });

  it('rejects over-deep nesting inside a moof child', () => {
    const nest = (n: number): number[] => (n === 0 ? [] : box('edts', nest(n - 1)));
    expect(parseMediaSegment(new Uint8Array(box('moof', nest(16))))).toMatchObject({ kind: 'ParseError' });
  });
});

// ---- donor fixtures --------------------------------------------------------------------------

describe('donor and sample fixtures', () => {
  const { donors, samples } = loadDonorFixtures();
  const all = [...Object.values(donors), ...Object.values(samples)];

  const parseAsset = (a: (typeof all)[number]): { init: ParsedInit; segs: ParsedSegment[] } => {
    const init = mustParse(parseInitSegment(a.initBytes));
    return { init, segs: a.segments.map((s) => mustParse(parseMediaSegment(s, init))) };
  };

  it.each(all.map((a) => [a.id, a] as const))('%s: sample ranges tile each mdat payload exactly', (_id, a) => {
    const { segs } = parseAsset(a);
    segs.forEach((seg, i) => {
      expect(seg.mdatRanges).toHaveLength(1);
      const mdat = seg.mdatRanges[0]!;
      expect(mdat.end).toBe(a.segments[i]!.length);
      const ranges = seg.moofs.flatMap((m) => m.trafs.flatMap((t) => t.truns.flatMap((r) => r.samples.map((s) => s.mdatByteRange))));
      let cursor = mdat.start;
      for (const r of ranges) {
        expect(r.start).toBe(cursor);
        cursor = r.end;
      }
      expect(cursor).toBe(mdat.end);
    });
  });

  it.each(all.map((a) => [a.id, a] as const))('%s: decode time is contiguous per track and equals presentation time', (_id, a) => {
    const { segs } = parseAsset(a);
    for (const seg of segs) {
      for (const traf of seg.moofs[0]!.trafs) {
        let t = traf.tfdt.baseMediaDecodeTime;
        for (const s of traf.truns.flatMap((r) => r.samples)) {
          expect(s.decodeTime).toBe(t);
          expect(s.presentationTime).toBe(s.decodeTime + s.compositionOffset);
          t += s.duration;
        }
      }
    }
  });

  it('sample-confidential-board carries the +1.25 s tfdt jump on s2 as raw ticks', () => {
    const { segs } = parseAsset(samples['sample-confidential-board']!);
    const tfdts = segs.map((s) => s.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime);
    expect(tfdts).toEqual([0n, 292500n, 472500n, 652500n]); // 0, 3.25 s, 5.25 s, 7.25 s at 90 kHz
  });

  it('donor-av-beat keeps independent raw tfdt values for audio and video (no per-track zeroing)', () => {
    const { init, segs } = parseAsset(donors['donor-av-beat']!);
    expect(init.tracks.map((t) => t.trackId)).toEqual([1, 2]);
    const second = segs[1]!.moofs[0]!.trafs;
    expect(second.map((t) => t.trackId)).toEqual([1, 2]);
    expect(second.map((t) => t.tfdt.baseMediaDecodeTime)).toEqual([174720n, 93184n]);
  });

  it('segments parse without init because ffmpeg writes durations and sizes per sample', () => {
    for (const a of all) for (const s of a.segments) expect(isParseError(parseMediaSegment(s))).toBe(false);
  });
});

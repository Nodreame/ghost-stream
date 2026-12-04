/**
 * Synthetic fMP4 builder and `fast-check` generators (tests only; Core `src/` stays DOM/fs free).
 *
 * Pipeline: `SegmentScenario` (plain data) -> {@link buildFmp4} -> `{ init, segment, expected }`.
 *
 * - `init`     init segment bytes (`ftyp` + `moov` with 1-4 tracks, `mdhd` timescale, `trex` defaults).
 * - `segment`  media segment bytes (`[styp] (moof mdat)+ [free]`), 1-3 `traf` per `moof`, 1-3 `trun`
 *              per `traf`, `tfdt` v0 and v1, per-trun choice of explicit or defaulted duration/size/flags.
 * - `expected` what a correct parser must report, derived from the scenario and NOT from any parser:
 *              per-track sample counts and duration sums, per-sample timing and absolute `mdat` byte
 *              ranges, the `traf` structure in file order, and the init track table.
 *
 * Reuse (task 10.2, P2): use {@link scenarioArb} for random scenarios, or build a scenario by hand and call
 * {@link buildFmp4}. Everything is deterministic: the same scenario always yields the same bytes.
 *
 * Layout facts the builder guarantees (so parser expectations are unambiguous):
 * - Every `trun` carries `data_offset` (flag 0x1), computed from the real output layout. A `traf` uses
 *   `default-base-is-moof` (tfhd 0x20000) or, when `baseIsMoof` is false, the implicit base (the end of the
 *   previous `traf`'s data, or the `moof` start for the first `traf`).
 * - Each `moof` is followed directly by its own `mdat`, whose payload is the samples in `traf`/`trun` order.
 */
import fc from 'fast-check';

// ---------------------------------------------------------------------------------------------
// Scenario types
// ---------------------------------------------------------------------------------------------

export type BoxSizeMode = 'normal' | 'large' | 'toEnd';

export interface TrackSpec {
  trackId: number;
  /** `mdhd` timescale (any positive u32). */
  timescale: number;
  mdhdVersion: 0 | 1;
  tkhdVersion: 0 | 1;
  /** `trex` defaults (`default_sample_duration`, `default_sample_size`, `default_sample_flags`). */
  trex: { duration: number; size: number; flags: number };
}

export interface SampleSpec {
  /** Used only when the owning trun has `durationFromTrun`. */
  duration: number;
  /** Payload bytes of the sample. Used only when the owning trun has `sizeFromTrun`. */
  size: number;
  /** Used only when the owning trun has `flagsFromTrun`. */
  flags: number;
  /** Used only when the owning trun has `withCompositionOffsets`. Unsigned for v0, int32 for v1. */
  compositionOffset: number;
}

export interface TrunSpec {
  version: 0 | 1;
  samples: SampleSpec[];
  /**
   * true: per-sample durations are written in the `trun` (flag 0x100).
   * false: the parser must fall back to `tfhd` default duration, else the `trex` default.
   */
  durationFromTrun: boolean;
  /** Same rule for sample size (flag 0x200). */
  sizeFromTrun: boolean;
  /** Same rule for sample flags (flag 0x400); falls back to `firstSampleFlags` (sample 0), `tfhd`, `trex`. */
  flagsFromTrun: boolean;
  /** Write per-sample composition offsets (flag 0x800). When false every offset is 0. */
  withCompositionOffsets: boolean;
  /** `first_sample_flags` (flag 0x4) when defined. */
  firstSampleFlags?: number | undefined;
}

export interface TrafSpec {
  trackId: number;
  tfdtVersion: 0 | 1;
  /** Must fit 32 bits for version 0, 64 bits for version 1. */
  baseMediaDecodeTime: bigint;
  /** `default-base-is-moof` (tfhd 0x20000). See the module notes for the alternative. */
  baseIsMoof: boolean;
  tfhdSampleDescriptionIndex?: number | undefined;
  tfhdDefaultDuration?: number | undefined;
  tfhdDefaultSize?: number | undefined;
  tfhdDefaultFlags?: number | undefined;
  /** An unknown child box placed between `tfdt` and the first `trun`. */
  extraBox?: { type: string; payload: number[] } | undefined;
  truns: TrunSpec[];
}

export interface MoofSpec {
  sequenceNumber: number;
  trafs: TrafSpec[];
}

export interface SegmentScenario {
  tracks: TrackSpec[];
  moofs: MoofSpec[];
  /** Emit a `styp` box before the first `moof`. */
  leadingStyp: boolean;
  /** Emit an unknown `free` box after the last `mdat`. */
  trailingFree: boolean;
  /** Write every `moof` header with a 64-bit largesize. */
  moofLarge: boolean;
  /** Size encoding of the LAST `mdat` (`toEnd` is downgraded to `normal` when `trailingFree`). Others are `normal`. */
  lastMdatSizeMode: BoxSizeMode;
  /**
   * Optional (task 10.2, P2). Bytes written at the start of every `mdat` payload; payload bytes beyond
   * its length keep the deterministic default pattern. The payload length is still the sum of sample sizes.
   */
  mdatPayload?: readonly number[] | undefined;
  /** Optional. Boxes (for example `udta`, `meta`) appended inside `moov` of the init segment, after `mvex`. */
  privateMoovBoxes?: readonly ExtraBoxSpec[] | undefined;
  /** Optional. Boxes appended inside every `trak` of the init segment, after `mdia`. */
  privateTrakBoxes?: readonly ExtraBoxSpec[] | undefined;
  /** Optional. Boxes appended to the media segment after the last `mdat` (and before a trailing `free`). */
  privateSegmentBoxes?: readonly ExtraBoxSpec[] | undefined;
}

/** A box with an arbitrary four-character type and raw payload bytes. */
export interface ExtraBoxSpec {
  type: string;
  payload: readonly number[];
}

// ---------------------------------------------------------------------------------------------
// Expected values
// ---------------------------------------------------------------------------------------------

export interface ExpectedSample {
  trackId: number;
  moofIndex: number;
  trafIndex: number;
  trunIndex: number;
  sampleIndex: number;
  decodeTime: bigint;
  presentationTime: bigint;
  duration: bigint;
  size: number;
  flags: number;
  compositionOffset: bigint;
  /** Absolute `[start, end)` in the media segment bytes. */
  byteRange: { start: number; end: number };
}

export interface ExpectedTraf {
  moofIndex: number;
  trafIndex: number;
  trackId: number;
  tfdtVersion: 0 | 1;
  baseMediaDecodeTime: bigint;
  trunSampleCounts: number[];
}

export interface ExpectedTrack {
  trackId: number;
  mdhdTimescale: number;
  trexDefaults: { defaultSampleDuration: bigint; defaultSampleSize: number; defaultSampleFlags: number };
}

export interface ExpectedTotals {
  sampleCount: number;
  durationSum: bigint;
}

export interface ExpectedSegment {
  /** Every sample in file order. */
  samples: ExpectedSample[];
  /** Every `traf` in file order. */
  trafs: ExpectedTraf[];
  /** Per `trackId`: sample count and duration sum over the whole segment. Only tracks that appear. */
  perTrack: Map<number, ExpectedTotals>;
  moofCount: number;
  mdatCount: number;
}

export interface BuiltFmp4 {
  init: Uint8Array;
  segment: Uint8Array;
  expected: ExpectedSegment & { tracks: ExpectedTrack[] };
}

// ---------------------------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------------------------

const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function cat(...parts: ReadonlyArray<ArrayLike<number>>): number[] {
  const out: number[] = [];
  for (const p of parts) for (let i = 0; i < p.length; i++) out.push(p[i]!);
  return out;
}

function u16(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}

function u32(n: number): number[] {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`${n} does not fit u32`);
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function i32(n: number): number[] {
  if (!Number.isInteger(n) || n < -0x80000000 || n > 0x7fffffff) throw new RangeError(`${n} does not fit i32`);
  return u32(n >>> 0);
}

function u64(n: bigint): number[] {
  if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError(`${n} does not fit u64`);
  const out: number[] = [];
  for (let s = 56n; s >= 0n; s -= 8n) out.push(Number((n >> s) & 0xffn));
  return out;
}

function box(type: string, payload: ArrayLike<number>, mode: BoxSizeMode = 'normal'): number[] {
  if (mode === 'large') return cat(u32(1), ascii(type), u64(BigInt(16 + payload.length)), payload);
  if (mode === 'toEnd') return cat(u32(0), ascii(type), payload);
  return cat(u32(8 + payload.length), ascii(type), payload);
}

function fullBox(type: string, version: number, flags: number, payload: ArrayLike<number> = []): number[] {
  return box(type, cat([version & 0xff, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], payload));
}

const zeros = (n: number): number[] => new Array<number>(n).fill(0);

// ---------------------------------------------------------------------------------------------
// Init segment
// ---------------------------------------------------------------------------------------------

function buildTrak(t: TrackSpec, extra: readonly ExtraBoxSpec[] = []): number[] {
  const tkhd =
    t.tkhdVersion === 1
      ? fullBox('tkhd', 1, 7, cat(u64(0n), u64(0n), u32(t.trackId), u32(0), u64(0n), zeros(60)))
      : fullBox('tkhd', 0, 7, cat(u32(0), u32(0), u32(t.trackId), u32(0), u32(0), zeros(60)));
  const mdhd =
    t.mdhdVersion === 1
      ? fullBox('mdhd', 1, 0, cat(u64(0n), u64(0n), u32(t.timescale), u64(0n), u16(0x55c4), u16(0)))
      : fullBox('mdhd', 0, 0, cat(u32(0), u32(0), u32(t.timescale), u32(0), u16(0x55c4), u16(0)));
  return box('trak', cat(tkhd, box('mdia', mdhd), ...extra.map((b) => box(b.type, b.payload))));
}

/**
 * Build an fMP4 init segment: `ftyp`, then `moov` = `mvhd`, one `trak` per track, `mvex` with one `trex` per
 * track. `extra` optionally appends boxes (task 10.2) inside every `trak` and inside `moov` after `mvex`.
 */
export function buildInitSegment(
  tracks: readonly TrackSpec[],
  extra: { trakBoxes?: readonly ExtraBoxSpec[] | undefined; moovBoxes?: readonly ExtraBoxSpec[] | undefined } = {},
): Uint8Array {
  const trexes = tracks.map((t) =>
    fullBox('trex', 0, 0, cat(u32(t.trackId), u32(1), u32(t.trex.duration), u32(t.trex.size), u32(t.trex.flags))),
  );
  const moov = box(
    'moov',
    cat(
      fullBox('mvhd', 0, 0, zeros(96)),
      ...tracks.map((t) => buildTrak(t, extra.trakBoxes)),
      box('mvex', cat(...trexes)),
      ...(extra.moovBoxes ?? []).map((b) => box(b.type, b.payload)),
    ),
  );
  return Uint8Array.from(cat(box('ftyp', cat(ascii('iso5'), u32(0), ascii('iso5'), ascii('dash'))), moov));
}

export function expectedTracks(tracks: readonly TrackSpec[]): ExpectedTrack[] {
  return tracks.map((t) => ({
    trackId: t.trackId,
    mdhdTimescale: t.timescale,
    trexDefaults: {
      defaultSampleDuration: BigInt(t.trex.duration),
      defaultSampleSize: t.trex.size,
      defaultSampleFlags: t.trex.flags,
    },
  }));
}

// ---------------------------------------------------------------------------------------------
// Media segment
// ---------------------------------------------------------------------------------------------

interface ResolvedSample {
  duration: number;
  size: number;
  flags: number;
  compositionOffset: number;
  decodeTime: bigint;
  /** Offset of the sample inside the owning `mdat` payload. */
  payloadOffset: number;
}

interface RunPlan {
  spec: TrunSpec;
  payloadOffset: number;
  samples: ResolvedSample[];
}

interface TrafPlan {
  spec: TrafSpec;
  runs: RunPlan[];
  /** Payload offsets of the traf's first and one-past-last data byte. */
  payloadStart: number;
  payloadEnd: number;
}

interface MoofPlan {
  trafs: TrafPlan[];
  payload: number[];
}

function planMoof(moof: MoofSpec, tracks: readonly TrackSpec[], fill?: readonly number[]): MoofPlan {
  const payload: number[] = [];
  const trafs = moof.trafs.map((traf): TrafPlan => {
    const track = tracks.find((t) => t.trackId === traf.trackId);
    if (!track) throw new RangeError(`traf references unknown track ${traf.trackId}`);
    const payloadStart = payload.length;
    let decode = traf.baseMediaDecodeTime;
    const runs = traf.truns.map((trun): RunPlan => {
      const payloadOffset = payload.length;
      const samples = trun.samples.map((s, i): ResolvedSample => {
        const duration = trun.durationFromTrun ? s.duration : (traf.tfhdDefaultDuration ?? track.trex.duration);
        const size = trun.sizeFromTrun ? s.size : (traf.tfhdDefaultSize ?? track.trex.size);
        let flags: number;
        if (trun.flagsFromTrun) flags = s.flags;
        else if (i === 0 && trun.firstSampleFlags !== undefined) flags = trun.firstSampleFlags;
        else flags = traf.tfhdDefaultFlags ?? track.trex.flags;
        const compositionOffset = trun.withCompositionOffsets ? s.compositionOffset : 0;
        const resolved: ResolvedSample = {
          duration,
          size,
          flags,
          compositionOffset,
          decodeTime: decode,
          payloadOffset: payload.length,
        };
        for (let j = 0; j < size; j++) payload.push((fill?.[payload.length] ?? payload.length * 31 + 7) & 0xff);
        decode += BigInt(duration);
        return resolved;
      });
      return { spec: trun, payloadOffset, samples };
    });
    return { spec: traf, runs, payloadStart, payloadEnd: payload.length };
  });
  return { trafs, payload };
}

function buildTfhd(traf: TrafSpec): number[] {
  const flags =
    (traf.baseIsMoof ? 0x20000 : 0) |
    (traf.tfhdSampleDescriptionIndex !== undefined ? 0x2 : 0) |
    (traf.tfhdDefaultDuration !== undefined ? 0x8 : 0) |
    (traf.tfhdDefaultSize !== undefined ? 0x10 : 0) |
    (traf.tfhdDefaultFlags !== undefined ? 0x20 : 0);
  return fullBox(
    'tfhd',
    0,
    flags,
    cat(
      u32(traf.trackId),
      traf.tfhdSampleDescriptionIndex !== undefined ? u32(traf.tfhdSampleDescriptionIndex) : [],
      traf.tfhdDefaultDuration !== undefined ? u32(traf.tfhdDefaultDuration) : [],
      traf.tfhdDefaultSize !== undefined ? u32(traf.tfhdDefaultSize) : [],
      traf.tfhdDefaultFlags !== undefined ? u32(traf.tfhdDefaultFlags) : [],
    ),
  );
}

function buildTfdt(traf: TrafSpec): number[] {
  return traf.tfdtVersion === 1
    ? fullBox('tfdt', 1, 0, u64(traf.baseMediaDecodeTime))
    : fullBox('tfdt', 0, 0, u32(Number(traf.baseMediaDecodeTime)));
}

function buildTrun(run: RunPlan, dataOffset: number): number[] {
  const t = run.spec;
  const flags =
    0x1 |
    (t.firstSampleFlags !== undefined ? 0x4 : 0) |
    (t.durationFromTrun ? 0x100 : 0) |
    (t.sizeFromTrun ? 0x200 : 0) |
    (t.flagsFromTrun ? 0x400 : 0) |
    (t.withCompositionOffsets ? 0x800 : 0);
  const body = cat(u32(t.samples.length), i32(dataOffset), t.firstSampleFlags !== undefined ? u32(t.firstSampleFlags) : []);
  t.samples.forEach((s) => {
    if (t.durationFromTrun) body.push(...u32(s.duration));
    if (t.sizeFromTrun) body.push(...u32(s.size));
    if (t.flagsFromTrun) body.push(...u32(s.flags));
    if (t.withCompositionOffsets) body.push(...(t.version === 1 ? i32(s.compositionOffset) : u32(s.compositionOffset)));
  });
  return fullBox('trun', t.version, flags, body);
}

function buildMoofBytes(
  moof: MoofSpec,
  plan: MoofPlan,
  moofStart: number,
  payloadAbs: number,
  large: boolean,
): number[] {
  const children: number[][] = [fullBox('mfhd', 0, 0, u32(moof.sequenceNumber))];
  plan.trafs.forEach((tp, i) => {
    // Mirrors the base-data-offset rules of ISO/IEC 14496-12 as used by HLS fMP4.
    const base = tp.spec.baseIsMoof || i === 0 ? moofStart : payloadAbs + plan.trafs[i - 1]!.payloadEnd;
    const parts: number[][] = [buildTfhd(tp.spec), buildTfdt(tp.spec)];
    if (tp.spec.extraBox) parts.push(box(tp.spec.extraBox.type, tp.spec.extraBox.payload));
    for (const run of tp.runs) parts.push(buildTrun(run, payloadAbs + run.payloadOffset - base));
    children.push(box('traf', cat(...parts)));
  });
  return box('moof', cat(...children), large ? 'large' : 'normal');
}

export function buildMediaSegment(scenario: SegmentScenario): { segment: Uint8Array; expected: ExpectedSegment } {
  const out: number[] = [];
  const samples: ExpectedSample[] = [];
  const trafs: ExpectedTraf[] = [];
  const perTrack = new Map<number, ExpectedTotals>();

  if (scenario.leadingStyp) out.push(...box('styp', cat(ascii('msdh'), u32(0), ascii('msdh'))));

  scenario.moofs.forEach((moof, moofIndex) => {
    const isLastMoof = moofIndex === scenario.moofs.length - 1;
    let mdatMode: BoxSizeMode = isLastMoof ? scenario.lastMdatSizeMode : 'normal';
    const hasTrailingBoxes = scenario.trailingFree || (scenario.privateSegmentBoxes?.length ?? 0) > 0;
    if (mdatMode === 'toEnd' && hasTrailingBoxes) mdatMode = 'normal';
    const mdatHeaderLength = mdatMode === 'large' ? 16 : 8;

    const plan = planMoof(moof, scenario.tracks, scenario.mdatPayload);
    const moofStart = out.length;
    // Pass 1 measures the moof (data_offset is a fixed 4 bytes), pass 2 writes the real offsets.
    const moofLength = buildMoofBytes(moof, plan, moofStart, 0, scenario.moofLarge).length;
    const payloadAbs = moofStart + moofLength + mdatHeaderLength;
    out.push(...buildMoofBytes(moof, plan, moofStart, payloadAbs, scenario.moofLarge));
    out.push(...box('mdat', plan.payload, mdatMode));

    plan.trafs.forEach((tp, trafIndex) => {
      const trackId = tp.spec.trackId;
      trafs.push({
        moofIndex,
        trafIndex,
        trackId,
        tfdtVersion: tp.spec.tfdtVersion,
        baseMediaDecodeTime: tp.spec.baseMediaDecodeTime,
        trunSampleCounts: tp.runs.map((r) => r.samples.length),
      });
      const totals = perTrack.get(trackId) ?? { sampleCount: 0, durationSum: 0n };
      tp.runs.forEach((run, trunIndex) => {
        run.samples.forEach((s, sampleIndex) => {
          const cto = BigInt(s.compositionOffset);
          samples.push({
            trackId,
            moofIndex,
            trafIndex,
            trunIndex,
            sampleIndex,
            decodeTime: s.decodeTime,
            presentationTime: s.decodeTime + cto,
            duration: BigInt(s.duration),
            size: s.size,
            flags: s.flags,
            compositionOffset: cto,
            byteRange: { start: payloadAbs + s.payloadOffset, end: payloadAbs + s.payloadOffset + s.size },
          });
          totals.sampleCount += 1;
          totals.durationSum += BigInt(s.duration);
        });
      });
      perTrack.set(trackId, totals);
    });
  });

  for (const b of scenario.privateSegmentBoxes ?? []) out.push(...box(b.type, b.payload));
  if (scenario.trailingFree) out.push(...box('free', [1, 2, 3, 4, 5]));

  return {
    segment: Uint8Array.from(out),
    expected: { samples, trafs, perTrack, moofCount: scenario.moofs.length, mdatCount: scenario.moofs.length },
  };
}

/** Build the init segment, the media segment and everything a correct parser must report about them. */
export function buildFmp4(scenario: SegmentScenario): BuiltFmp4 {
  const { segment, expected } = buildMediaSegment(scenario);
  return {
    init: buildInitSegment(scenario.tracks, {
      trakBoxes: scenario.privateTrakBoxes,
      moovBoxes: scenario.privateMoovBoxes,
    }),
    segment,
    expected: { ...expected, tracks: expectedTracks(scenario.tracks) },
  };
}

// ---------------------------------------------------------------------------------------------
// fast-check generators
// ---------------------------------------------------------------------------------------------

const u32Arb = fc.integer({ min: 0, max: 0xffffffff });
const durationArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 5000 }) },
  { weight: 1, arbitrary: u32Arb },
);
const sizeArb = fc.integer({ min: 0, max: 12 });
const version01 = fc.constantFrom<0 | 1>(0, 1);

const trackArb = (trackId: number): fc.Arbitrary<TrackSpec> =>
  fc.record({
    trackId: fc.constant(trackId),
    timescale: fc.oneof(
      fc.constantFrom(1000, 12800, 44100, 48000, 90000),
      fc.integer({ min: 1, max: 0xffffffff }),
    ),
    mdhdVersion: version01,
    tkhdVersion: version01,
    trex: fc.record({ duration: durationArb, size: sizeArb, flags: u32Arb }),
  });

const sampleArb = (version: 0 | 1): fc.Arbitrary<SampleSpec> =>
  fc.record({
    duration: durationArb,
    size: sizeArb,
    flags: u32Arb,
    compositionOffset:
      version === 1
        ? fc.oneof(fc.integer({ min: -1000, max: 1000 }), fc.integer({ min: -0x80000000, max: 0x7fffffff }))
        : fc.oneof(fc.integer({ min: 0, max: 1000 }), u32Arb),
  });

/** One `trun`: 0-6 samples, random field-presence flags, version 0 (unsigned CTO) or 1 (signed CTO). */
export const trunArb: fc.Arbitrary<TrunSpec> = version01.chain((version) =>
  fc.record({
    version: fc.constant(version),
    samples: fc.array(sampleArb(version), { minLength: 0, maxLength: 6 }),
    durationFromTrun: fc.boolean(),
    sizeFromTrun: fc.boolean(),
    flagsFromTrun: fc.boolean(),
    withCompositionOffsets: fc.boolean(),
    firstSampleFlags: fc.option(u32Arb, { nil: undefined }),
  }),
);

const tfdtArb: fc.Arbitrary<Pick<TrafSpec, 'tfdtVersion' | 'baseMediaDecodeTime'>> = version01.chain((v) =>
  v === 0
    ? fc.record({
        tfdtVersion: fc.constant<0 | 1>(0),
        baseMediaDecodeTime: fc.bigInt({ min: 0n, max: 0xffffffffn }),
      })
    : fc.record({
        tfdtVersion: fc.constant<0 | 1>(1),
        baseMediaDecodeTime: fc.oneof(
          fc.bigInt({ min: 0n, max: 0xffffffffffffffffn }),
          fc.constantFrom(0n, 0xffffffffn, 0x100000000n, 0xffffffffffffffffn),
        ),
      }),
);

const trafArb = (trackId: number): fc.Arbitrary<TrafSpec> =>
  fc
    .tuple(
      tfdtArb,
      fc.record({
        trackId: fc.constant(trackId),
        baseIsMoof: fc.boolean(),
        tfhdSampleDescriptionIndex: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
        tfhdDefaultDuration: fc.option(durationArb, { nil: undefined }),
        tfhdDefaultSize: fc.option(sizeArb, { nil: undefined }),
        tfhdDefaultFlags: fc.option(u32Arb, { nil: undefined }),
        extraBox: fc.option(
          fc.record({
            type: fc.constantFrom('free', 'skip', 'sdtp'),
            payload: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 8 }),
          }),
          { nil: undefined },
        ),
        truns: fc.array(trunArb, { minLength: 1, maxLength: 3 }),
      }),
    )
    .map(([tfdt, rest]) => ({ ...rest, ...tfdt }));

const moofArb = (tracks: readonly TrackSpec[]): fc.Arbitrary<MoofSpec> =>
  fc.record({
    sequenceNumber: fc.integer({ min: 1, max: 1000 }),
    trafs: fc
      .shuffledSubarray(
        tracks.map((t) => t.trackId),
        { minLength: 1, maxLength: Math.min(3, tracks.length) },
      )
      .chain((ids) => fc.tuple(...ids.map(trafArb)) as unknown as fc.Arbitrary<TrafSpec[]>),
  });

/** Random scenarios: 1-4 tracks, 1-2 `moof`, 1-3 `traf` per `moof`, 1-3 `trun` per `traf`, `tfdt` v0 and v1. */
export const scenarioArb: fc.Arbitrary<SegmentScenario> = fc
  .uniqueArray(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 4 })
  .chain((ids) =>
    (fc.tuple(...ids.map(trackArb)) as unknown as fc.Arbitrary<TrackSpec[]>).chain((tracks) =>
      fc.record({
        tracks: fc.constant(tracks),
        moofs: fc.array(moofArb(tracks), { minLength: 1, maxLength: 2 }),
        leadingStyp: fc.boolean(),
        trailingFree: fc.boolean(),
        moofLarge: fc.boolean(),
        lastMdatSizeMode: fc.constantFrom<BoxSizeMode>('normal', 'large', 'toEnd'),
      }),
    ),
  );

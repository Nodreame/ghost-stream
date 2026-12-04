/**
 * ISOBMFF_Serializer: `serializeInitSegment` and `serializeMediaSegment` (Requirements 2.1 - 2.5).
 *
 * Pure and synchronous. The serializer mirrors the parser:
 *
 * - Parse then serialize with no modification yields the input bytes exactly (Requirement 2.3).
 * - Unknown boxes ({@link RawBox}) are emitted unchanged (Requirement 2.5).
 * - `tfdt` is written as version 1 when the value exceeds 2^32 - 1, otherwise the original version
 *   is preserved (Requirement 2.4). The version is re-derived from the value on every write.
 * - `mdat` payload bytes are supplied by the caller (`mdatPayloads`, one per `mdat` in file order),
 *   so the Grafter can pass donor payloads through untouched.
 *
 * ## Data offsets are recomputed, never copied
 *
 * `trun.dataOffset` is relative to a base (`tfhd.baseDataOffset`, the `moof` start, or the end of
 * the previous `traf`'s data) and therefore depends on the size of every box before the `mdat`.
 * Editing `tfdt` (v0 -> v1 adds 4 bytes), `trun` flags or sample counts changes the `moof` size, so a
 * stored `dataOffset` would go stale. The serializer instead lays the whole segment out first
 * (box sizes do not depend on offset *values*, because `data_offset` is a fixed 4 bytes) and then
 * writes each flagged `dataOffset` as `(output position of the run's first byte) - (output base)`.
 *
 * The run's position is located from the parse result: the first sample's `mdatByteRange.start`
 * identifies the `mdat` and the byte offset inside its payload. That offset is carried over to the
 * output `mdat`. `trun.dataOffset` is therefore treated as informational and is ignored whenever
 * the run's first sample can be located in an `mdat`; it is only used verbatim as a fallback for
 * runs that cannot be located (no samples, or a range outside every `mdat`).
 *
 * ## Editing contract for the Grafter
 *
 * - Edit `traf.tfdt.baseMediaDecodeTime` and `trun.samples[i].duration` in place on a parsed donor
 *   segment, keep `mdatByteRange` and `size` as parsed, and pass the donor payloads (see
 *   {@link extractMdatPayloads}). Offsets are recomputed.
 * - Sample `duration` is written only if `trun.flags & 0x100`. If the flag is clear and a sample's
 *   duration differs from the implicit default (`tfhd` default duration, else the `trex` default
 *   when `options.init` is given), the serializer sets `0x100` in the written `trun` so the edit is
 *   never silently dropped. The input structure is never mutated.
 * - `tfhd.baseDataOffset` (rare in HLS) is written as is; only `dataOffset` is recomputed against it.
 *
 * Caller-contract violations (wrong number of payloads, a value that does not fit its field, a
 * recomputed `data_offset` outside int32) throw a `RangeError`. Parsing is the place for typed
 * errors; a serializer fed a structure it cannot represent is a programming error.
 *
 * Known limits inherited from the parser: `tfhd`, `tfdt` and `trun` are assumed to use a plain
 * 32-bit size and to carry no trailing bytes; `moov` is opaque and never rewritten.
 */
import type {
  BoxSizeMode,
  MoofBox,
  ParsedInit,
  ParsedSegment,
  RawBox,
  TfdtBox,
  TfhdBox,
  TrackInfo,
  TrafBox,
  TrunBox,
} from './types.js';

/** `tfhd` flag bits. */
const TFHD_BASE_DATA_OFFSET = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x000002;
const TFHD_DEFAULT_SAMPLE_DURATION = 0x000008;
const TFHD_DEFAULT_SAMPLE_SIZE = 0x000010;
const TFHD_DEFAULT_SAMPLE_FLAGS = 0x000020;
const TFHD_DEFAULT_BASE_IS_MOOF = 0x020000;

/** `trun` flag bits. */
export const TRUN_DATA_OFFSET = 0x000001;
export const TRUN_FIRST_SAMPLE_FLAGS = 0x000004;
export const TRUN_SAMPLE_DURATION = 0x000100;
export const TRUN_SAMPLE_SIZE = 0x000200;
export const TRUN_SAMPLE_FLAGS = 0x000400;
export const TRUN_SAMPLE_CTO = 0x000800;

const UINT32_MAX = 0xffffffff;
const UINT64_MAX = (1n << 64n) - 1n;
const INT32_MIN = -0x80000000;
const INT32_MAX = 0x7fffffff;

export interface SerializeOptions {
  /**
   * Init segment (or its tracks) supplying `trex` defaults. Only used to decide whether an edited
   * sample duration needs `trun` flag 0x100 when `tfhd` has no default duration of its own.
   */
  init?: ParsedInit | readonly TrackInfo[];
}

// ---------------------------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------------------------

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function fourCC(type: string): Uint8Array {
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) out[i] = type.charCodeAt(i) & 0xff;
  return out;
}

function checkUint32(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new RangeError(`${what} ${value} does not fit in an unsigned 32-bit field`);
  }
  return value;
}

function checkUint32Big(value: bigint, what: string): number {
  if (value < 0n || value > BigInt(UINT32_MAX)) {
    throw new RangeError(`${what} ${value} does not fit in an unsigned 32-bit field`);
  }
  return Number(value);
}

/**
 * Box header for a box with `payloadLength` payload bytes. `size` is encoded as in the input where
 * possible: `large` always uses the 64-bit form; `toEnd` (size 0) is only valid for the last box of
 * its container, otherwise a plain size is written; a plain size that would overflow 32 bits is
 * promoted to the 64-bit form.
 */
function boxHeader(type: string, payloadLength: number, mode: BoxSizeMode, isLast: boolean): Uint8Array {
  let effective: BoxSizeMode = mode;
  if (effective === 'toEnd' && !isLast) effective = 'normal';
  if (effective === 'normal' && 8 + payloadLength > UINT32_MAX) effective = 'large';

  const headerSize = effective === 'large' ? 16 : 8;
  const out = new Uint8Array(headerSize);
  const view = new DataView(out.buffer);
  if (effective === 'large') {
    view.setUint32(0, 1);
    out.set(fourCC(type), 4);
    view.setBigUint64(8, BigInt(headerSize + payloadLength));
  } else {
    view.setUint32(0, effective === 'toEnd' ? 0 : headerSize + payloadLength);
    out.set(fourCC(type), 4);
  }
  return out;
}

function wrapBox(type: string, payload: Uint8Array, mode: BoxSizeMode, isLast: boolean): Uint8Array {
  return concat([boxHeader(type, payload.length, mode, isLast), payload]);
}

// ---------------------------------------------------------------------------------------------
// Init segment
// ---------------------------------------------------------------------------------------------

/**
 * Write an init segment back to bytes by concatenating every top-level box verbatim
 * (`ParsedInit.rawBoxes`). `tracks` is a read-only view derived from `moov` and is not consulted:
 * Ghost Stream never rewrites `moov`.
 */
export function serializeInitSegment(parsed: ParsedInit): Uint8Array {
  return concat(parsed.rawBoxes.map((b: RawBox) => b.bytes));
}

// ---------------------------------------------------------------------------------------------
// Media segment: leaf boxes
// ---------------------------------------------------------------------------------------------

function buildTfhd(tfhd: TfhdBox): Uint8Array {
  const flags = tfhd.flags;
  const size =
    16 +
    (flags & TFHD_BASE_DATA_OFFSET ? 8 : 0) +
    (flags & TFHD_SAMPLE_DESCRIPTION_INDEX ? 4 : 0) +
    (flags & TFHD_DEFAULT_SAMPLE_DURATION ? 4 : 0) +
    (flags & TFHD_DEFAULT_SAMPLE_SIZE ? 4 : 0) +
    (flags & TFHD_DEFAULT_SAMPLE_FLAGS ? 4 : 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size);
  out.set(fourCC('tfhd'), 4);
  view.setUint32(8, ((tfhd.version & 0xff) << 24) | (flags & 0xffffff));
  view.setUint32(12, checkUint32(tfhd.trackId, 'tfhd trackId'));
  let p = 16;
  if (flags & TFHD_BASE_DATA_OFFSET) {
    const v = tfhd.baseDataOffset ?? 0n;
    if (v < 0n || v > UINT64_MAX) throw new RangeError(`tfhd baseDataOffset ${v} does not fit in 64 bits`);
    view.setBigUint64(p, v);
    p += 8;
  }
  if (flags & TFHD_SAMPLE_DESCRIPTION_INDEX) {
    view.setUint32(p, checkUint32(tfhd.sampleDescriptionIndex ?? 0, 'tfhd sampleDescriptionIndex'));
    p += 4;
  }
  if (flags & TFHD_DEFAULT_SAMPLE_DURATION) {
    view.setUint32(p, checkUint32Big(tfhd.defaultSampleDuration ?? 0n, 'tfhd defaultSampleDuration'));
    p += 4;
  }
  if (flags & TFHD_DEFAULT_SAMPLE_SIZE) {
    view.setUint32(p, checkUint32(tfhd.defaultSampleSize ?? 0, 'tfhd defaultSampleSize'));
    p += 4;
  }
  if (flags & TFHD_DEFAULT_SAMPLE_FLAGS) {
    view.setUint32(p, checkUint32(tfhd.defaultSampleFlags ?? 0, 'tfhd defaultSampleFlags'));
  }
  return out;
}

/** Requirement 2.4: v1 above 2^32 - 1, otherwise the original version. */
function buildTfdt(tfdt: TfdtBox): Uint8Array {
  const value = tfdt.baseMediaDecodeTime;
  if (value < 0n || value > UINT64_MAX) {
    throw new RangeError(`tfdt baseMediaDecodeTime ${value} is outside [0, 2^64 - 1]`);
  }
  const version = value > BigInt(UINT32_MAX) ? 1 : tfdt.version;
  const size = version === 1 ? 20 : 16;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size);
  out.set(fourCC('tfdt'), 4);
  view.setUint32(8, ((version & 0xff) << 24) | (tfdt.flags & 0xffffff));
  if (version === 1) view.setBigUint64(12, value);
  else view.setUint32(12, Number(value));
  return out;
}

/**
 * Implicit duration of a sample when `trun` carries none: `tfhd` default, else `trex` default.
 * `undefined` when neither is known to the serializer.
 */
function implicitDuration(
  tfhd: TfhdBox,
  trex: ReadonlyMap<number, TrackInfo['trexDefaults']> | undefined,
): bigint | undefined {
  if (tfhd.flags & TFHD_DEFAULT_SAMPLE_DURATION) return tfhd.defaultSampleDuration ?? 0n;
  return trex?.get(tfhd.trackId)?.defaultSampleDuration;
}

function buildTrun(
  trun: TrunBox,
  tfhd: TfhdBox,
  trex: ReadonlyMap<number, TrackInfo['trexDefaults']> | undefined,
  dataOffset: number,
): Uint8Array {
  let flags = trun.flags & 0xffffff;

  // Never silently drop an edited duration: promote to explicit per-sample durations.
  if (!(flags & TRUN_SAMPLE_DURATION)) {
    const implicit = implicitDuration(tfhd, trex);
    if (implicit !== undefined && trun.samples.some((s) => s.duration !== implicit)) {
      flags |= TRUN_SAMPLE_DURATION;
    }
  }

  const samples = trun.samples;
  const hasDuration = (flags & TRUN_SAMPLE_DURATION) !== 0;
  const hasSize = (flags & TRUN_SAMPLE_SIZE) !== 0;
  const hasFlags = (flags & TRUN_SAMPLE_FLAGS) !== 0;
  const hasCto = (flags & TRUN_SAMPLE_CTO) !== 0;
  const perSample = 4 * ((hasDuration ? 1 : 0) + (hasSize ? 1 : 0) + (hasFlags ? 1 : 0) + (hasCto ? 1 : 0));

  const size =
    16 + (flags & TRUN_DATA_OFFSET ? 4 : 0) + (flags & TRUN_FIRST_SAMPLE_FLAGS ? 4 : 0) + samples.length * perSample;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size);
  out.set(fourCC('trun'), 4);
  view.setUint32(8, ((trun.version & 0xff) << 24) | flags);
  view.setUint32(12, samples.length); // `samples` is authoritative; `sampleCount` is derived.
  let p = 16;
  if (flags & TRUN_DATA_OFFSET) {
    if (!Number.isInteger(dataOffset) || dataOffset < INT32_MIN || dataOffset > INT32_MAX) {
      throw new RangeError(`recomputed trun data_offset ${dataOffset} does not fit in int32`);
    }
    view.setInt32(p, dataOffset);
    p += 4;
  }
  if (flags & TRUN_FIRST_SAMPLE_FLAGS) {
    view.setUint32(p, checkUint32(trun.firstSampleFlags ?? 0, 'trun first_sample_flags'));
    p += 4;
  }
  for (const s of samples) {
    if (hasDuration) {
      view.setUint32(p, checkUint32Big(s.duration, 'trun sample duration'));
      p += 4;
    }
    if (hasSize) {
      view.setUint32(p, checkUint32(s.size, 'trun sample size'));
      p += 4;
    }
    if (hasFlags) {
      view.setUint32(p, checkUint32(s.flags, 'trun sample flags'));
      p += 4;
    }
    if (hasCto) {
      const cto = s.compositionOffset;
      if (trun.version === 1) {
        if (cto < BigInt(INT32_MIN) || cto > BigInt(INT32_MAX)) {
          throw new RangeError(`trun v1 composition offset ${cto} does not fit in int32`);
        }
        view.setInt32(p, Number(cto));
      } else {
        view.setUint32(p, checkUint32Big(cto, 'trun v0 composition offset'));
      }
      p += 4;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Media segment: layout and containers
// ---------------------------------------------------------------------------------------------

/** Where a run's first byte sits inside the (original) `mdat` payloads. */
interface RunAnchor {
  mdatIndex: number;
  /** Byte offset from the start of that `mdat`'s payload. */
  offset: number;
}

/** Output positions needed to compute data offsets; `null` during the sizing pass. */
interface Placement {
  /** Output offset of the `moof` start. */
  moofStart: bigint;
  /** Output offset of each `mdat` payload start, indexed like `ParsedSegment.mdatRanges`. */
  payloadStarts: readonly bigint[];
}

type TrexMap = ReadonlyMap<number, TrackInfo['trexDefaults']>;

function locateRun(parsed: ParsedSegment, trun: TrunBox): RunAnchor | null {
  const first = trun.samples[0];
  if (!first) return null;
  const pos = first.mdatByteRange.start;
  // Strict containment first so a zero-size first sample at the end of one `mdat` is not mistaken for the next.
  for (let i = 0; i < parsed.mdatRanges.length; i++) {
    const r = parsed.mdatRanges[i]!;
    if (pos >= r.start && pos < r.end) return { mdatIndex: i, offset: pos - r.start };
  }
  for (let i = 0; i < parsed.mdatRanges.length; i++) {
    const r = parsed.mdatRanges[i]!;
    if (pos >= r.start && pos <= r.end) return { mdatIndex: i, offset: pos - r.start };
  }
  return null;
}

function sumSizes(trun: TrunBox): bigint {
  let total = 0n;
  for (const s of trun.samples) total += BigInt(s.size);
  return total;
}

function buildTraf(
  traf: TrafBox,
  anchors: readonly (RunAnchor | null)[],
  placement: Placement | null,
  prevTrafDataEnd: bigint | undefined,
  trex: TrexMap | undefined,
  isLast: boolean,
): { bytes: Uint8Array; dataEnd: bigint | undefined } {
  // Base data offset, mirroring the parser's rules (only meaningful when a placement exists).
  let base = 0n;
  if (placement) {
    if (traf.tfhd.flags & TFHD_BASE_DATA_OFFSET) base = traf.tfhd.baseDataOffset ?? 0n;
    else if (traf.tfhd.flags & TFHD_DEFAULT_BASE_IS_MOOF) base = placement.moofStart;
    else base = prevTrafDataEnd ?? placement.moofStart;
  }
  let cursor = base;

  const parts: Uint8Array[] = [];
  for (const child of traf.children) {
    if (child.kind === 'raw') {
      parts.push(child.box.bytes);
    } else if (child.kind === 'tfhd') {
      parts.push(buildTfhd(traf.tfhd));
    } else if (child.kind === 'tfdt') {
      parts.push(buildTfdt(traf.tfdt));
    } else {
      const trun = traf.truns[child.index]!;
      let dataOffset = 0;
      if (placement) {
        const anchor = anchors[child.index] ?? null;
        let start: bigint;
        if (anchor) start = placement.payloadStarts[anchor.mdatIndex]! + BigInt(anchor.offset);
        else if (trun.flags & TRUN_DATA_OFFSET) start = base + BigInt(trun.dataOffset ?? 0);
        else start = cursor;
        const rel = start - base;
        // Out-of-int32 values are reported by buildTrun when the field is actually written.
        dataOffset = rel < BigInt(INT32_MIN) || rel > BigInt(INT32_MAX) ? Number.NaN : Number(rel);
        cursor = start + sumSizes(trun);
      }
      parts.push(buildTrun(trun, traf.tfhd, trex, dataOffset));
    }
  }
  return { bytes: wrapBox('traf', concat(parts), traf.sizeMode, isLast), dataEnd: placement ? cursor : undefined };
}

function buildMoof(
  moof: MoofBox,
  anchors: readonly (readonly (RunAnchor | null)[])[],
  placement: Placement | null,
  trex: TrexMap | undefined,
  isLast: boolean,
): Uint8Array {
  let prevTrafDataEnd: bigint | undefined;
  const parts: Uint8Array[] = [];
  const lastChild = moof.children.length - 1;
  moof.children.forEach((child, i) => {
    if (child.kind === 'raw') {
      parts.push(child.box.bytes);
      return;
    }
    const res = buildTraf(moof.trafs[child.index]!, anchors[child.index]!, placement, prevTrafDataEnd, trex, i === lastChild);
    prevTrafDataEnd = res.dataEnd;
    parts.push(res.bytes);
  });
  return wrapBox('moof', concat(parts), moof.sizeMode, isLast);
}

function trexMapOf(init: SerializeOptions['init']): TrexMap | undefined {
  if (init === undefined) return undefined;
  const tracks = Array.isArray(init) ? (init as readonly TrackInfo[]) : (init as ParsedInit).tracks;
  const map = new Map<number, TrackInfo['trexDefaults']>();
  for (const t of tracks) if (!map.has(t.trackId)) map.set(t.trackId, t.trexDefaults);
  return map;
}

/**
 * Slice the `mdat` payloads out of the input a segment was parsed from, in file order, as the
 * `mdatPayloads` argument of {@link serializeMediaSegment}. Returns views into `bytes` (no copy).
 */
export function extractMdatPayloads(parsed: ParsedSegment, bytes: Uint8Array): Uint8Array[] {
  return parsed.mdatRanges.map((r) => bytes.subarray(r.start, r.end));
}

/**
 * Write a media segment back to bytes in `parsed.layout` order. `mdatPayloads[i]` is the payload of
 * the `i`-th `mdat` (same order as `parsed.mdatRanges`); its length may differ from the parsed
 * range. Every flagged `trun.dataOffset` is recomputed from the output layout (see module docs).
 *
 * @throws RangeError when `mdatPayloads.length !== parsed.mdatRanges.length` or a value does not fit its field.
 */
export function serializeMediaSegment(
  parsed: ParsedSegment,
  mdatPayloads: readonly Uint8Array[],
  options: SerializeOptions = {},
): Uint8Array {
  if (mdatPayloads.length !== parsed.mdatRanges.length) {
    throw new RangeError(
      `expected ${parsed.mdatRanges.length} mdat payload(s) but received ${mdatPayloads.length}`,
    );
  }
  const trex = trexMapOf(options.init);
  const anchors = parsed.moofs.map((moof) => moof.trafs.map((traf) => traf.truns.map((t) => locateRun(parsed, t))));
  const lastTop = parsed.layout.length - 1;

  const mdatHeader = (index: number, isLast: boolean): Uint8Array =>
    boxHeader('mdat', mdatPayloads[index]!.length, parsed.mdatRanges[index]!.sizeMode, isLast);

  // Pass 1: sizes. `data_offset` has a fixed width, so sizes do not depend on offset values.
  const lengths = parsed.layout.map((child, i) => {
    const isLast = i === lastTop;
    if (child.kind === 'raw') return child.box.bytes.length;
    if (child.kind === 'moof') return buildMoof(parsed.moofs[child.index]!, anchors[child.index]!, null, trex, isLast).length;
    return mdatHeader(child.index, isLast).length + mdatPayloads[child.index]!.length;
  });

  const starts: number[] = [];
  const payloadStarts: bigint[] = new Array<bigint>(parsed.mdatRanges.length).fill(0n);
  let at = 0;
  parsed.layout.forEach((child, i) => {
    starts.push(at);
    if (child.kind === 'mdat') {
      payloadStarts[child.index] = BigInt(at + (lengths[i]! - mdatPayloads[child.index]!.length));
    }
    at += lengths[i]!;
  });

  // Pass 2: write with real offsets.
  const out: Uint8Array[] = [];
  parsed.layout.forEach((child, i) => {
    const isLast = i === lastTop;
    if (child.kind === 'raw') {
      out.push(child.box.bytes);
    } else if (child.kind === 'moof') {
      const placement: Placement = { moofStart: BigInt(starts[i]!), payloadStarts };
      out.push(buildMoof(parsed.moofs[child.index]!, anchors[child.index]!, placement, trex, isLast));
    } else {
      out.push(mdatHeader(child.index, isLast), mdatPayloads[child.index]!);
    }
  });
  return concat(out);
}

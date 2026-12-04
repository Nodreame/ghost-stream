/**
 * ISOBMFF_Parser: `parseInitSegment` and `parseMediaSegment` (Requirements 1.1 - 1.9).
 *
 * Pure and synchronous. Never throws for malformed input: every failure is returned as a
 * {@link ParseError} carrying the byte offset and box type. All tick values are raw per-track
 * values (`bigint`); no per-track zero-normalization happens here (Requirement 1.9). The single
 * Common_Origin subtraction is applied later by Timeline_Arithmetic.
 */
import {
  type BoxHeader,
  isParseError,
  parseError,
  readChildBoxes,
  requireChild,
} from './box-reader.js';
import type {
  BoxSizeMode,
  MdatRange,
  MoofBox,
  MoofChild,
  ParsedInit,
  ParsedSegment,
  ParseError,
  RawBox,
  SampleTiming,
  SegmentChild,
  TfdtBox,
  TfhdBox,
  TrackInfo,
  TrafBox,
  TrafChild,
  TrunBox,
} from './types.js';

type TrexDefaults = TrackInfo['trexDefaults'];

/** `tfhd` flag bits. */
const TFHD_BASE_DATA_OFFSET = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x000002;
const TFHD_DEFAULT_SAMPLE_DURATION = 0x000008;
const TFHD_DEFAULT_SAMPLE_SIZE = 0x000010;
const TFHD_DEFAULT_SAMPLE_FLAGS = 0x000020;
const TFHD_DEFAULT_BASE_IS_MOOF = 0x020000;

/** `trun` flag bits. */
const TRUN_DATA_OFFSET = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS = 0x000004;
const TRUN_SAMPLE_DURATION = 0x000100;
const TRUN_SAMPLE_SIZE = 0x000200;
const TRUN_SAMPLE_FLAGS = 0x000400;
const TRUN_SAMPLE_CTO = 0x000800;

/**
 * Pure container boxes whose children are walked recursively to enforce the 16-level nesting cap
 * (Requirement 1.8), even when the container is otherwise not interpreted. `udta`/`meta` are left
 * out on purpose: real files pad them with bytes that are not boxes.
 */
const NESTING_CONTAINERS: ReadonlySet<string> = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'mvex', 'moof', 'traf', 'mfra', 'sinf', 'schi',
]);

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function rawBoxOf(bytes: Uint8Array, h: BoxHeader): RawBox {
  // `new Uint8Array(typedArray)` copies, so the RawBox never aliases the input (or a Node Buffer pool).
  return { type: h.type, bytes: new Uint8Array(bytes.subarray(h.start, h.end)) };
}

function sizeModeOf(view: DataView, h: BoxHeader): BoxSizeMode {
  const size32 = view.getUint32(h.start);
  if (size32 === 1) return 'large';
  if (size32 === 0) return 'toEnd';
  return 'normal';
}

/** Recursively read the children of known container boxes so over-deep nesting is reported. */
function checkNesting(view: DataView, h: BoxHeader): ParseError | null {
  if (!NESTING_CONTAINERS.has(h.type)) return null;
  const children = readChildBoxes(view, h.payloadStart, h.end, h.depth + 1);
  if (isParseError(children)) return children;
  for (const child of children) {
    const err = checkNesting(view, child);
    if (err) return err;
  }
  return null;
}

function truncated(view: DataView, h: BoxHeader, what: string): ParseError {
  return parseError(h.start, h.type, `truncated '${h.type}' box: ${what}`, view.byteLength);
}

function payloadLength(h: BoxHeader): number {
  return h.end - h.payloadStart;
}

// ---------------------------------------------------------------------------------------------
// Init segment
// ---------------------------------------------------------------------------------------------

function readTrackId(view: DataView, tkhd: BoxHeader): number | ParseError {
  if (payloadLength(tkhd) < 4) return truncated(view, tkhd, 'missing version/flags');
  const version = view.getUint8(tkhd.payloadStart);
  if (version > 1) {
    return parseError(tkhd.start, tkhd.type, `unsupported tkhd version ${version}`, view.byteLength);
  }
  const idOffset = tkhd.payloadStart + (version === 1 ? 20 : 12);
  if (idOffset + 4 > tkhd.end) return truncated(view, tkhd, 'missing track_ID');
  return view.getUint32(idOffset);
}

function readMdhdTimescale(view: DataView, mdhd: BoxHeader): number | ParseError {
  if (payloadLength(mdhd) < 4) return truncated(view, mdhd, 'missing version/flags');
  const version = view.getUint8(mdhd.payloadStart);
  if (version > 1) {
    return parseError(mdhd.start, mdhd.type, `unsupported mdhd version ${version}`, view.byteLength);
  }
  const tsOffset = mdhd.payloadStart + (version === 1 ? 20 : 12);
  if (tsOffset + 4 > mdhd.end) return truncated(view, mdhd, 'missing timescale');
  return view.getUint32(tsOffset);
}

function readTrex(view: DataView, trex: BoxHeader): { trackId: number; defaults: TrexDefaults } | ParseError {
  // version/flags(4) track_ID(4) default_sample_description_index(4) duration(4) size(4) flags(4)
  if (payloadLength(trex) < 24) return truncated(view, trex, 'expected 24 payload bytes');
  const p = trex.payloadStart;
  return {
    trackId: view.getUint32(p + 4),
    defaults: {
      defaultSampleDuration: BigInt(view.getUint32(p + 12)),
      defaultSampleSize: view.getUint32(p + 16),
      defaultSampleFlags: view.getUint32(p + 20),
    },
  };
}

/**
 * Parse an fMP4 init segment (Requirement 1.1): per track the ID, the `mdhd` timescale and the
 * `trex` defaults, in `trak` file order. Every top-level box is retained verbatim in `rawBoxes`.
 */
export function parseInitSegment(bytes: Uint8Array): ParsedInit | ParseError {
  const view = viewOf(bytes);
  const total = view.byteLength;

  const top = readChildBoxes(view, 0, total, 1);
  if (isParseError(top)) return top;
  for (const box of top) {
    const err = checkNesting(view, box);
    if (err) return err;
  }

  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return parseError(0, null, "init segment has no 'moov' box", total);

  const moovChildren = readChildBoxes(view, moov.payloadStart, moov.end, moov.depth + 1);
  if (isParseError(moovChildren)) return moovChildren;

  const mvex = requireChild(moovChildren, 'mvex', moov, total);
  if (isParseError(mvex)) return mvex;
  const mvexChildren = readChildBoxes(view, mvex.payloadStart, mvex.end, mvex.depth + 1);
  if (isParseError(mvexChildren)) return mvexChildren;

  const trexByTrack = new Map<number, TrexDefaults>();
  for (const child of mvexChildren) {
    if (child.type !== 'trex') continue;
    const trex = readTrex(view, child);
    if (isParseError(trex)) return trex;
    if (!trexByTrack.has(trex.trackId)) trexByTrack.set(trex.trackId, trex.defaults);
  }

  const tracks: TrackInfo[] = [];
  for (const trak of moovChildren) {
    if (trak.type !== 'trak') continue;
    const trakChildren = readChildBoxes(view, trak.payloadStart, trak.end, trak.depth + 1);
    if (isParseError(trakChildren)) return trakChildren;

    const tkhd = requireChild(trakChildren, 'tkhd', trak, total);
    if (isParseError(tkhd)) return tkhd;
    const mdia = requireChild(trakChildren, 'mdia', trak, total);
    if (isParseError(mdia)) return mdia;
    const mdiaChildren = readChildBoxes(view, mdia.payloadStart, mdia.end, mdia.depth + 1);
    if (isParseError(mdiaChildren)) return mdiaChildren;
    const mdhd = requireChild(mdiaChildren, 'mdhd', mdia, total);
    if (isParseError(mdhd)) return mdhd;

    const trackId = readTrackId(view, tkhd);
    if (isParseError(trackId)) return trackId;
    const mdhdTimescale = readMdhdTimescale(view, mdhd);
    if (isParseError(mdhdTimescale)) return mdhdTimescale;

    const trexDefaults = trexByTrack.get(trackId);
    if (!trexDefaults) {
      return parseError(mvex.start, mvex.type, `no 'trex' box for track ${trackId}`, total);
    }
    tracks.push({ trackId, mdhdTimescale, trexDefaults: { ...trexDefaults } });
  }

  return { tracks, rawBoxes: top.map((b) => rawBoxOf(bytes, b)) };
}

// ---------------------------------------------------------------------------------------------
// Media segment: leaf boxes
// ---------------------------------------------------------------------------------------------

function readTfhd(view: DataView, h: BoxHeader): TfhdBox | ParseError {
  if (payloadLength(h) < 8) return truncated(view, h, 'expected at least 8 payload bytes');
  let p = h.payloadStart;
  const word = view.getUint32(p);
  const version = word >>> 24;
  const flags = word & 0xffffff;
  const trackId = view.getUint32(p + 4);
  p += 8;

  const need =
    (flags & TFHD_BASE_DATA_OFFSET ? 8 : 0) +
    (flags & TFHD_SAMPLE_DESCRIPTION_INDEX ? 4 : 0) +
    (flags & TFHD_DEFAULT_SAMPLE_DURATION ? 4 : 0) +
    (flags & TFHD_DEFAULT_SAMPLE_SIZE ? 4 : 0) +
    (flags & TFHD_DEFAULT_SAMPLE_FLAGS ? 4 : 0);
  if (p + need > h.end) return truncated(view, h, 'optional fields exceed the box');

  const tfhd: TfhdBox = { version, flags, trackId };
  if (flags & TFHD_BASE_DATA_OFFSET) {
    tfhd.baseDataOffset = view.getBigUint64(p);
    p += 8;
  }
  if (flags & TFHD_SAMPLE_DESCRIPTION_INDEX) {
    tfhd.sampleDescriptionIndex = view.getUint32(p);
    p += 4;
  }
  if (flags & TFHD_DEFAULT_SAMPLE_DURATION) {
    tfhd.defaultSampleDuration = BigInt(view.getUint32(p));
    p += 4;
  }
  if (flags & TFHD_DEFAULT_SAMPLE_SIZE) {
    tfhd.defaultSampleSize = view.getUint32(p);
    p += 4;
  }
  if (flags & TFHD_DEFAULT_SAMPLE_FLAGS) {
    tfhd.defaultSampleFlags = view.getUint32(p);
  }
  return tfhd;
}

/** `tfdt` v0 reads the 32-bit field, v1 the full 64-bit field; both as `bigint` (Requirements 1.3, 1.4). */
function readTfdt(view: DataView, h: BoxHeader): TfdtBox | ParseError {
  if (payloadLength(h) < 4) return truncated(view, h, 'missing version/flags');
  const word = view.getUint32(h.payloadStart);
  const version = word >>> 24;
  const flags = word & 0xffffff;
  if (version === 0) {
    if (payloadLength(h) < 8) return truncated(view, h, 'missing 32-bit baseMediaDecodeTime');
    return { version: 0, baseMediaDecodeTime: BigInt(view.getUint32(h.payloadStart + 4)), flags };
  }
  if (version === 1) {
    if (payloadLength(h) < 12) return truncated(view, h, 'missing 64-bit baseMediaDecodeTime');
    return { version: 1, baseMediaDecodeTime: view.getBigUint64(h.payloadStart + 4), flags };
  }
  return parseError(h.start, h.type, `unsupported tfdt version ${version}`, view.byteLength);
}

interface TrunContext {
  tfhd: TfhdBox;
  trex: TrexDefaults | undefined;
  /** Absolute base data offset of the owning `traf`. */
  base: bigint;
  /** Where the next `trun` without `data_offset` starts (end of the previous run's data). */
  nextData: bigint;
  /** Running Decode_Timeline cursor: `tfdt` plus every duration consumed so far in this `traf`. */
  decodeCursor: bigint;
}

function unresolved(view: DataView, h: BoxHeader, field: string): ParseError {
  return parseError(
    h.start,
    h.type,
    `sample ${field} is absent from 'trun' and 'tfhd' and no 'trex' defaults were supplied for the track`,
    view.byteLength,
  );
}

/**
 * Parse one `trun`, resolving per-sample duration, size, flags and composition offset
 * (Requirement 1.5) and the absolute `mdat` byte range of every sample (Requirement 1.7).
 * Advances `ctx.nextData` and `ctx.decodeCursor` on success.
 */
function readTrun(view: DataView, h: BoxHeader, ctx: TrunContext): TrunBox | ParseError {
  const total = view.byteLength;
  if (payloadLength(h) < 8) return truncated(view, h, 'expected at least 8 payload bytes');
  let p = h.payloadStart;
  const word = view.getUint32(p);
  const version = word >>> 24;
  const flags = word & 0xffffff;
  if (version > 1) return parseError(h.start, h.type, `unsupported trun version ${version}`, total);
  const sampleCount = view.getUint32(p + 4);
  p += 8;

  let dataOffset: number | undefined;
  let firstSampleFlags: number | undefined;
  if (flags & TRUN_DATA_OFFSET) {
    if (p + 4 > h.end) return truncated(view, h, 'missing data_offset');
    dataOffset = view.getInt32(p);
    p += 4;
  }
  if (flags & TRUN_FIRST_SAMPLE_FLAGS) {
    if (p + 4 > h.end) return truncated(view, h, 'missing first_sample_flags');
    firstSampleFlags = view.getUint32(p);
    p += 4;
  }

  const hasDuration = (flags & TRUN_SAMPLE_DURATION) !== 0;
  const hasSize = (flags & TRUN_SAMPLE_SIZE) !== 0;
  const hasFlags = (flags & TRUN_SAMPLE_FLAGS) !== 0;
  const hasCto = (flags & TRUN_SAMPLE_CTO) !== 0;
  const perSample = 4 * ((hasDuration ? 1 : 0) + (hasSize ? 1 : 0) + (hasFlags ? 1 : 0) + (hasCto ? 1 : 0));

  // Bound allocation by the input: sample entries must fit in the box, and an entry-less `trun`
  // cannot claim more samples than there are input bytes.
  if (perSample > 0) {
    if (p + sampleCount * perSample > h.end) {
      return truncated(view, h, `${sampleCount} sample entries do not fit in the box`);
    }
  } else if (sampleCount > total) {
    return parseError(h.start, h.type, `sample count ${sampleCount} exceeds the input length`, total);
  }

  // Fallbacks for absent per-sample fields: `tfhd` default, then `trex` default.
  const defDuration = ctx.tfhd.defaultSampleDuration ?? ctx.trex?.defaultSampleDuration;
  const defSize = ctx.tfhd.defaultSampleSize ?? ctx.trex?.defaultSampleSize;
  const defFlags = ctx.tfhd.defaultSampleFlags ?? ctx.trex?.defaultSampleFlags;
  if (sampleCount > 0) {
    if (!hasDuration && defDuration === undefined) return unresolved(view, h, 'duration');
    if (!hasSize && defSize === undefined) return unresolved(view, h, 'size');
    // Sample flags never affect timing or byte ranges, so an unresolvable value falls back to 0
    // instead of failing the whole parse (unlike duration and size).
  }

  const runStart = dataOffset !== undefined ? ctx.base + BigInt(dataOffset) : ctx.nextData;
  if (runStart < 0n || runStart > BigInt(total)) {
    return parseError(h.start, h.type, `sample data starts at ${runStart}, outside the ${total}-byte input`, total);
  }

  const samples: SampleTiming[] = [];
  let dataPos = Number(runStart);
  let decode = ctx.decodeCursor;

  for (let i = 0; i < sampleCount; i++) {
    let duration = defDuration ?? 0n;
    let size = defSize ?? 0;
    let sampleFlags = defFlags ?? 0;
    let cto = 0n;

    if (hasDuration) {
      duration = BigInt(view.getUint32(p));
      p += 4;
    }
    if (hasSize) {
      size = view.getUint32(p);
      p += 4;
    }
    if (hasFlags) {
      sampleFlags = view.getUint32(p);
      p += 4;
    } else if (i === 0 && firstSampleFlags !== undefined) {
      sampleFlags = firstSampleFlags;
    }
    if (hasCto) {
      cto = BigInt(version === 1 ? view.getInt32(p) : view.getUint32(p));
      p += 4;
    }

    if (dataPos + size > total) {
      return parseError(
        h.start,
        h.type,
        `sample ${i} data range [${dataPos}, ${dataPos + size}) lies outside the ${total}-byte input`,
        total,
      );
    }
    samples.push({
      decodeTime: decode,
      presentationTime: decode + cto,
      duration,
      size,
      flags: sampleFlags,
      compositionOffset: cto,
      mdatByteRange: { start: dataPos, end: dataPos + size },
    });
    dataPos += size;
    decode += duration;
  }

  ctx.nextData = BigInt(dataPos);
  ctx.decodeCursor = decode;

  const trun: TrunBox = { sampleCount, samples, version: version as 0 | 1, flags };
  if (dataOffset !== undefined) trun.dataOffset = dataOffset;
  if (firstSampleFlags !== undefined) trun.firstSampleFlags = firstSampleFlags;
  return trun;
}

// ---------------------------------------------------------------------------------------------
// Media segment: traf / moof / top level
// ---------------------------------------------------------------------------------------------

/** Mutable state shared by the `traf` boxes of one `moof`. */
interface MoofState {
  moofStart: number;
  /** Absolute offset where the previous `traf` stopped consuming sample data (implicit base for the next one). */
  prevTrafDataEnd: bigint | undefined;
}

function parseTraf(
  view: DataView,
  bytes: Uint8Array,
  h: BoxHeader,
  state: MoofState,
  trexByTrack: ReadonlyMap<number, TrexDefaults> | undefined,
): TrafBox | ParseError {
  const total = view.byteLength;
  const children = readChildBoxes(view, h.payloadStart, h.end, h.depth + 1);
  if (isParseError(children)) return children;

  const tfhdHeader = requireChild(children, 'tfhd', h, total);
  if (isParseError(tfhdHeader)) return tfhdHeader;
  const tfdtHeader = requireChild(children, 'tfdt', h, total);
  if (isParseError(tfdtHeader)) return tfdtHeader;
  const trunRequired = requireChild(children, 'trun', h, total);
  if (isParseError(trunRequired)) return trunRequired;

  const tfhd = readTfhd(view, tfhdHeader);
  if (isParseError(tfhd)) return tfhd;
  const tfdt = readTfdt(view, tfdtHeader);
  if (isParseError(tfdt)) return tfdt;

  let base: bigint;
  if (tfhd.baseDataOffset !== undefined) base = tfhd.baseDataOffset;
  else if (tfhd.flags & TFHD_DEFAULT_BASE_IS_MOOF) base = BigInt(state.moofStart);
  else base = state.prevTrafDataEnd ?? BigInt(state.moofStart);

  const ctx: TrunContext = {
    tfhd,
    trex: trexByTrack?.get(tfhd.trackId),
    base,
    nextData: base,
    decodeCursor: tfdt.baseMediaDecodeTime,
  };

  const truns: TrunBox[] = [];
  const order: TrafChild[] = [];
  for (const child of children) {
    if (child === tfhdHeader) {
      order.push({ kind: 'tfhd' });
    } else if (child === tfdtHeader) {
      order.push({ kind: 'tfdt' });
    } else if (child.type === 'trun') {
      const trun = readTrun(view, child, ctx);
      if (isParseError(trun)) return trun;
      order.push({ kind: 'trun', index: truns.length });
      truns.push(trun);
    } else {
      const nesting = checkNesting(view, child);
      if (nesting) return nesting;
      order.push({ kind: 'raw', box: rawBoxOf(bytes, child) });
    }
  }

  state.prevTrafDataEnd = ctx.nextData;
  return {
    trackId: tfhd.trackId,
    tfhd,
    tfdt,
    truns,
    sizeMode: sizeModeOf(view, h),
    children: order,
  };
}

function parseMoof(
  view: DataView,
  bytes: Uint8Array,
  h: BoxHeader,
  trexByTrack: ReadonlyMap<number, TrexDefaults> | undefined,
): MoofBox | ParseError {
  const children = readChildBoxes(view, h.payloadStart, h.end, h.depth + 1);
  if (isParseError(children)) return children;

  const state: MoofState = { moofStart: h.start, prevTrafDataEnd: undefined };
  const trafs: TrafBox[] = [];
  const order: MoofChild[] = [];
  for (const child of children) {
    if (child.type === 'traf') {
      const traf = parseTraf(view, bytes, child, state, trexByTrack);
      if (isParseError(traf)) return traf;
      order.push({ kind: 'traf', index: trafs.length });
      trafs.push(traf);
    } else {
      const nesting = checkNesting(view, child);
      if (nesting) return nesting;
      order.push({ kind: 'raw', box: rawBoxOf(bytes, child) });
    }
  }
  return { trafs, sizeMode: sizeModeOf(view, h), children: order };
}

function trexMapOf(init: ParsedInit | readonly TrackInfo[] | undefined): Map<number, TrexDefaults> | undefined {
  if (init === undefined) return undefined;
  const tracks = Array.isArray(init) ? (init as readonly TrackInfo[]) : (init as ParsedInit).tracks;
  const map = new Map<number, TrexDefaults>();
  for (const t of tracks) if (!map.has(t.trackId)) map.set(t.trackId, t.trexDefaults);
  return map;
}

/**
 * Parse an fMP4 media segment (Requirements 1.2 - 1.7, 1.9): every `moof` with every `traf`,
 * `tfhd`, `tfdt` and `trun` in file order, each sample with raw Decode_Timeline and
 * Presentation_Timeline ticks and its absolute byte range in `bytes`.
 *
 * `init` supplies the `trex` defaults (a {@link ParsedInit} or its `tracks`). Without it, a sample
 * duration or size that is absent from both `trun` and `tfhd` cannot be resolved and yields a
 * `ParseError` rather than a silently wrong timing. Unresolvable sample flags resolve to 0.
 */
export function parseMediaSegment(
  bytes: Uint8Array,
  init?: ParsedInit | readonly TrackInfo[],
): ParsedSegment | ParseError {
  const view = viewOf(bytes);
  const total = view.byteLength;
  const trexByTrack = trexMapOf(init);

  const top = readChildBoxes(view, 0, total, 1);
  if (isParseError(top)) return top;

  const moofs: MoofBox[] = [];
  const mdatRanges: MdatRange[] = [];
  const rawBoxes: RawBox[] = [];
  const layout: SegmentChild[] = [];

  for (const box of top) {
    if (box.type === 'moof') {
      const moof = parseMoof(view, bytes, box, trexByTrack);
      if (isParseError(moof)) return moof;
      layout.push({ kind: 'moof', index: moofs.length });
      moofs.push(moof);
    } else if (box.type === 'mdat') {
      layout.push({ kind: 'mdat', index: mdatRanges.length });
      mdatRanges.push({
        start: box.payloadStart,
        end: box.end,
        headerSize: box.headerSize,
        sizeMode: sizeModeOf(view, box),
      });
    } else {
      const err = checkNesting(view, box);
      if (err) return err;
      const raw = rawBoxOf(bytes, box);
      layout.push({ kind: 'raw', box: raw });
      rawBoxes.push(raw);
    }
  }

  if (moofs.length === 0) return parseError(0, null, "media segment has no 'moof' box", total);
  return { moofs, mdatRanges, rawBoxes, layout };
}

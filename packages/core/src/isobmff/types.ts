/**
 * ISO-BMFF structure types (design.md, "ISOBMFF_Parser / ISOBMFF_Serializer").
 *
 * All 64-bit quantities (`tfdt`, durations, composition-adjusted times) are `bigint`.
 * Tick values are raw per-track values; no per-track zero-origin is ever applied here
 * (Requirement 1.9).
 *
 * Besides the resolved timing the parser keeps the raw layout information that the serializer
 * (task 2.3) needs to reproduce the input byte-for-byte (Requirement 2.3): child box order,
 * header/`trun`/`tfhd` flags, optional-field presence, `data_offset`, box size encodings and
 * unknown boxes. All byte offsets are absolute offsets into the parsed input buffer.
 */

/** Typed parse failure. The parser returns this instead of throwing (Requirement 1.8). */
export type ParseError = {
  kind: 'ParseError';
  /** Byte offset of the offending box header (or of the failed read). Never beyond the input length. */
  offset: number;
  /** Four-character box type, or `null` when the header itself could not be read. */
  boxType: string | null;
  message: string;
};

/** Opaque, unmodelled box kept verbatim (header included) for byte-for-byte re-emission (Requirement 2.5). */
export interface RawBox {
  type: string;
  bytes: Uint8Array;
}

/**
 * How a box's size was written in the input: a plain 32-bit size (`normal`), `size == 1` followed
 * by a 64-bit largesize (`large`), or `size == 0` meaning "extends to the end of the container" (`toEnd`).
 * Only recorded for the boxes the serializer has to rebuild (`moof`, `traf`, `mdat`); other known
 * leaf boxes (`tfhd`, `tfdt`, `trun`) are assumed to use a plain 32-bit size.
 */
export type BoxSizeMode = 'normal' | 'large' | 'toEnd';

export interface TrackInfo {
  trackId: number;
  mdhdTimescale: number;
  trexDefaults: {
    defaultSampleDuration: bigint;
    defaultSampleSize: number;
    defaultSampleFlags: number;
  };
}

export interface SampleTiming {
  /** Decode_Timeline (tfdt + cumulative durations), per-track timescale. Raw ticks, never zero-normalized. */
  decodeTime: bigint;
  /** Presentation_Timeline: `decodeTime + compositionOffset`. Raw ticks. */
  presentationTime: bigint;
  /** Sample duration in track ticks, resolved: `trun` entry, else `tfhd` default, else `trex` default. */
  duration: bigint;
  /** Sample size in bytes, resolved the same way. */
  size: number;
  /**
   * Resolved sample flags: per-sample `trun` entry, else `first_sample_flags` (first sample only,
   * when `trun` flag 0x4 is set), else `tfhd` default, else `trex` default.
   */
  flags: number;
  /**
   * Composition time offset in track ticks (`trun` entry; unsigned in `trun` v0, signed in v1).
   * 0 when the `trun` carries no composition offsets.
   */
  compositionOffset: bigint;
  /** Absolute `[start, end)` byte range of the sample payload in the parsed input buffer. */
  mdatByteRange: { start: number; end: number };
}

export interface TrunBox {
  sampleCount: number;
  samples: SampleTiming[];
  /** `trun` box version (0 or 1); version 1 makes composition offsets signed. */
  version: 0 | 1;
  /** 24-bit `trun` tr_flags. Tells which per-sample fields are present in the box (0x100 duration, 0x200 size, 0x400 flags, 0x800 composition offset). */
  flags: number;
  /** Signed 32-bit `data_offset`; present only when `flags & 0x1`. */
  dataOffset?: number;
  /** `first_sample_flags`; present only when `flags & 0x4`. */
  firstSampleFlags?: number;
}

export interface TfdtBox {
  version: 0 | 1;
  baseMediaDecodeTime: bigint;
  /** 24-bit full-box flags (normally 0). */
  flags: number;
}

/** Track fragment header. Optional fields are present iff the matching `flags` bit is set. */
export interface TfhdBox {
  version: number;
  /** 24-bit `tf_flags`. */
  flags: number;
  trackId: number;
  /** flag 0x1 */
  baseDataOffset?: bigint;
  /** flag 0x2 */
  sampleDescriptionIndex?: number;
  /** flag 0x8 */
  defaultSampleDuration?: bigint;
  /** flag 0x10 */
  defaultSampleSize?: number;
  /** flag 0x20 */
  defaultSampleFlags?: number;
}

/** Child of a `traf`, in file order. `index` points into {@link TrafBox.truns}. */
export type TrafChild =
  | { kind: 'tfhd' }
  | { kind: 'tfdt' }
  | { kind: 'trun'; index: number }
  | { kind: 'raw'; box: RawBox };

export interface TrafBox {
  /** Mirrors `tfhd.trackId`. */
  trackId: number;
  tfhd: TfhdBox;
  tfdt: TfdtBox;
  truns: TrunBox[];
  sizeMode: BoxSizeMode;
  /** Child boxes in file order; unknown children are kept as {@link RawBox}. Authoritative for serialization order. */
  children: TrafChild[];
}

/** Child of a `moof`, in file order. `index` points into {@link MoofBox.trafs}. `mfhd` and other boxes are raw. */
export type MoofChild = { kind: 'traf'; index: number } | { kind: 'raw'; box: RawBox };

export interface MoofBox {
  trafs: TrafBox[];
  sizeMode: BoxSizeMode;
  /** Child boxes in file order (`mfhd` and unknown boxes as {@link RawBox}). */
  children: MoofChild[];
}

/** `mdat` payload location plus the header facts the serializer needs. */
export interface MdatRange {
  /** Absolute payload start (after the box header). */
  start: number;
  /** Absolute payload end (exclusive). */
  end: number;
  /** Header length in bytes (8, or 16 with largesize). */
  headerSize: number;
  sizeMode: BoxSizeMode;
}

/** Top-level box of a media segment, in file order. `index` points into `moofs` / `mdatRanges`. */
export type SegmentChild =
  | { kind: 'moof'; index: number }
  | { kind: 'mdat'; index: number }
  | { kind: 'raw'; box: RawBox };

export interface ParsedInit {
  /** Tracks in `trak` file order, derived from `moov`. Read-only view; `rawBoxes` is what gets re-emitted. */
  tracks: TrackInfo[];
  /**
   * Every top-level box of the init segment in file order, verbatim (`ftyp`, `moov`, unknown boxes).
   * `moov` is kept opaque because Ghost Stream never rewrites it.
   */
  rawBoxes: RawBox[];
}

export interface ParsedSegment {
  moofs: MoofBox[];
  /** One entry per `mdat`, in file order. */
  mdatRanges: MdatRange[];
  /** Unknown top-level boxes (`styp`, `sidx`, `free`, ...), in file order. */
  rawBoxes: RawBox[];
  /** Every top-level box in file order. Authoritative for serialization order. */
  layout: SegmentChild[];
}

import type { ParseError } from './types.js';

/** Maximum box nesting depth (Requirement 1.8). Top-level boxes are depth 1. */
export const MAX_BOX_DEPTH = 16;

/** Decoded box header. All offsets are absolute positions in the underlying `DataView`. */
export interface BoxHeader {
  /** Four-character type (latin1). For `uuid` boxes this is `'uuid'`. */
  type: string;
  /** Absolute offset of the first header byte. */
  start: number;
  /** Header length in bytes: 8, 16 (largesize), 24 (uuid) or 32 (largesize + uuid). */
  headerSize: number;
  /** Absolute offset one past the last byte of the box. */
  end: number;
  /** Absolute offset of the first payload byte (`start + headerSize`). */
  payloadStart: number;
  /** 16-byte extended type for `uuid` boxes, otherwise `null`. */
  userType: Uint8Array | null;
  /** Nesting depth of this box; top-level boxes are 1. */
  depth: number;
}

export function parseError(
  offset: number,
  boxType: string | null,
  message: string,
  inputLength?: number,
): ParseError {
  let safe = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  if (inputLength !== undefined && safe > inputLength) safe = inputLength;
  return { kind: 'ParseError', offset: safe, boxType, message };
}

export function isParseError(value: unknown): value is ParseError {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'ParseError'
  );
}

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

/**
 * Read one box header at `offset`, constrained to the container range `[offset, containerEnd)`.
 *
 * Handles 32-bit `size`, `size == 0` (extends to `containerEnd`), 64-bit `largesize`
 * (`size == 1`) and `uuid` extended types. `depth` is the depth of the box being read
 * (1 for top level); depth above {@link MAX_BOX_DEPTH} yields a `ParseError`.
 *
 * Never throws: every failure is returned as a `ParseError`.
 */
export function readBoxHeader(
  view: DataView,
  offset: number,
  containerEnd: number,
  depth: number,
): BoxHeader | ParseError {
  const total = view.byteLength;
  if (!Number.isInteger(offset) || offset < 0 || offset > total) {
    return parseError(offset, null, `box offset ${offset} is outside the input`, total);
  }
  if (!Number.isInteger(containerEnd) || containerEnd < offset || containerEnd > total) {
    return parseError(offset, null, `container end ${containerEnd} is outside the input`, total);
  }
  if (!Number.isInteger(depth) || depth > MAX_BOX_DEPTH) {
    return parseError(offset, null, `box nesting exceeds ${MAX_BOX_DEPTH} levels`, total);
  }
  if (containerEnd - offset < 8) {
    return parseError(offset, null, 'truncated box header', total);
  }

  const size32 = view.getUint32(offset);
  const type = readFourCC(view, offset + 4);
  let headerSize = 8;
  let end: number;

  if (size32 === 1) {
    if (containerEnd - offset < 16) {
      return parseError(offset, type, 'truncated largesize box header', total);
    }
    const largeSize = view.getBigUint64(offset + 8);
    headerSize = 16;
    if (largeSize > BigInt(containerEnd - offset)) {
      return parseError(
        offset,
        type,
        `box declares size ${largeSize} but only ${containerEnd - offset} bytes remain`,
        total,
      );
    }
    end = offset + Number(largeSize);
  } else if (size32 === 0) {
    end = containerEnd;
  } else {
    if (size32 > containerEnd - offset) {
      return parseError(
        offset,
        type,
        `box declares size ${size32} but only ${containerEnd - offset} bytes remain`,
        total,
      );
    }
    end = offset + size32;
  }

  let userType: Uint8Array | null = null;
  if (type === 'uuid') {
    if (containerEnd - offset < headerSize + 16) {
      return parseError(offset, type, 'truncated uuid box header', total);
    }
    userType = new Uint8Array(view.buffer, view.byteOffset + offset + headerSize, 16).slice();
    headerSize += 16;
  }

  if (end - offset < headerSize) {
    return parseError(
      offset,
      type,
      `box size ${end - offset} is smaller than its ${headerSize}-byte header`,
      total,
    );
  }

  return { type, start: offset, headerSize, end, payloadStart: offset + headerSize, userType, depth };
}

/**
 * Read every direct child box in `[start, end)`, in file order. `depth` is the depth of the
 * children (parent depth + 1). Returns the first `ParseError` encountered.
 */
export function readChildBoxes(
  view: DataView,
  start: number,
  end: number,
  depth: number,
): BoxHeader[] | ParseError {
  const boxes: BoxHeader[] = [];
  let cursor = start;
  while (cursor < end) {
    const header = readBoxHeader(view, cursor, end, depth);
    if (isParseError(header)) return header;
    boxes.push(header);
    cursor = header.end; // header.end > cursor always (size >= headerSize >= 8)
  }
  return boxes;
}

/** Return the first child of `type`, or a `ParseError` naming the missing required child. */
export function requireChild(
  children: readonly BoxHeader[],
  type: string,
  parent: Pick<BoxHeader, 'type' | 'start'>,
  inputLength?: number,
): BoxHeader | ParseError {
  const found = children.find((c) => c.type === type);
  if (found) return found;
  return parseError(
    parent.start,
    parent.type,
    `required child box '${type}' is missing from '${parent.type}'`,
    inputLength,
  );
}

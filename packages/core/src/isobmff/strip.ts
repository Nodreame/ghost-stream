/**
 * Remove `udta` and `meta` boxes from an init segment (Requirement 6.7).
 *
 * The public donors are built with `ffmpeg`, which writes an encoder tag in `moov/udta/meta`. The
 * Ghost_Stream_Output must contain no `udta` or `meta` box, so the Grafter regenerates the init
 * segment through this function. Only the container boxes listed in {@link CONTAINER_TYPES} are
 * walked, every other box is copied verbatim, and sizes of the walked containers are recomputed.
 * An input without private boxes is returned byte-for-byte unchanged.
 *
 * Pure and never throws for malformed input: failures are returned as a `ParseError`.
 */
import { isParseError, readChildBoxes } from './box-reader.js';
import type { BoxHeader } from './box-reader.js';
import type { ParseError } from './types.js';

const PRIVATE_TYPES: ReadonlySet<string> = new Set(['udta', 'meta']);
const CONTAINER_TYPES: ReadonlySet<string> = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'edts',
  'dinf',
  'mvex',
]);

interface Rebuilt {
  bytes: Uint8Array;
  changed: boolean;
}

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

function rebuildBox(bytes: Uint8Array, view: DataView, box: BoxHeader): Rebuilt | ParseError {
  const original = bytes.subarray(box.start, box.end);
  if (!CONTAINER_TYPES.has(box.type)) return { bytes: original, changed: false };

  const children = readChildBoxes(view, box.payloadStart, box.end, box.depth + 1);
  if (isParseError(children)) return children;

  const parts: Uint8Array[] = [];
  let changed = false;
  for (const child of children) {
    if (PRIVATE_TYPES.has(child.type)) {
      changed = true;
      continue;
    }
    const rebuilt = rebuildBox(bytes, view, child);
    if (isParseError(rebuilt)) return rebuilt;
    changed = changed || rebuilt.changed;
    parts.push(rebuilt.bytes);
  }
  if (!changed) return { bytes: original, changed: false };

  const payload = concat(parts);
  const headerSize = box.headerSize === 16 ? 16 : 8;
  const header = new Uint8Array(headerSize);
  const headerView = new DataView(header.buffer);
  if (headerSize === 16) {
    headerView.setUint32(0, 1);
    headerView.setBigUint64(8, BigInt(16 + payload.length));
  } else {
    headerView.setUint32(0, 8 + payload.length);
  }
  for (let i = 0; i < 4; i++) header[4 + i] = box.type.charCodeAt(i) & 0xff;
  return { bytes: concat([header, payload]), changed: true };
}

/** Return `bytes` without any `udta` or `meta` box, as a new array. See the module comment. */
export function stripPrivateBoxes(bytes: Uint8Array): Uint8Array | ParseError {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = readChildBoxes(view, 0, bytes.length, 1);
  if (isParseError(top)) return top;
  const parts: Uint8Array[] = [];
  for (const box of top) {
    if (PRIVATE_TYPES.has(box.type)) continue;
    const rebuilt = rebuildBox(bytes, view, box);
    if (isParseError(rebuilt)) return rebuilt;
    parts.push(rebuilt.bytes);
  }
  return concat(parts);
}

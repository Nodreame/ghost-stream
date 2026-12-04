/**
 * SHA-256 of the single `mdat` payload of an fMP4 segment, or `null` when the bytes do not parse or do
 * not hold exactly one `mdat`. Uses only Core's public parser and hash. Pure.
 */
import { isParseError, readChildBoxes, sha256Hex } from '@ghost-stream/core';

export function mdatPayloadSha256(bytes: Uint8Array): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = readChildBoxes(view, 0, bytes.length, 1);
  if (isParseError(top)) return null;
  const mdats = top.filter((b) => b.type === 'mdat');
  if (mdats.length !== 1) return null;
  const mdat = mdats[0]!;
  return sha256Hex(bytes.subarray(mdat.payloadStart, mdat.end));
}

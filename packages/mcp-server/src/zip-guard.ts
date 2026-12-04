/**
 * Cheap ZIP central-directory check that runs BEFORE `extractPack` (Requirement 23.5 hardening).
 *
 * `extractPack` inflates every entry. A small archive can declare gigabytes of output (a ZIP bomb), so
 * this guard reads only the end-of-central-directory record and the central directory headers and
 * rejects archives that declare too many entries or too many uncompressed bytes. ZIP64 archives are
 * rejected too: a Repro Pack is far below the 4 GiB / 65535 entry limits that need ZIP64.
 *
 * It reads sizes and counts only. Entry names are never decoded or returned.
 */
import { MAX_PACK_ENTRIES, MAX_PACK_UNCOMPRESSED_BYTES } from './limits.js';

export type ZipGuardReason = 'archive-unreadable' | 'too-many-entries' | 'too-large-when-unpacked' | 'zip64-unsupported';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

/** `null` when the declared structure is acceptable, otherwise the rejection category. */
export function checkZipBounds(zip: Uint8Array): ZipGuardReason | null {
  if (zip.length < EOCD_MIN) return 'archive-unreadable';
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

  let eocd = -1;
  const lowest = Math.max(0, zip.length - EOCD_MIN - MAX_COMMENT);
  for (let p = zip.length - EOCD_MIN; p >= lowest; p--) {
    if (view.getUint32(p, true) === EOCD_SIGNATURE) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) return 'archive-unreadable';

  const entryCount = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    return 'zip64-unsupported';
  }
  if (entryCount > MAX_PACK_ENTRIES) return 'too-many-entries';
  if (directoryOffset + directorySize > eocd) return 'archive-unreadable';

  let position = directoryOffset;
  let total = 0;
  for (let i = 0; i < entryCount; i++) {
    if (position + 46 > zip.length || view.getUint32(position, true) !== CENTRAL_SIGNATURE) {
      return 'archive-unreadable';
    }
    const compressed = view.getUint32(position + 20, true);
    const uncompressed = view.getUint32(position + 24, true);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) return 'zip64-unsupported';
    total += uncompressed;
    if (total > MAX_PACK_UNCOMPRESSED_BYTES) return 'too-large-when-unpacked';
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    position += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

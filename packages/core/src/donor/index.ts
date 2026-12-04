/**
 * DonorTemplate loading and validation (Requirements 6.2, 6.3, 6.4).
 *
 * Pure: the host reads the manifest JSON and the donor bytes; this module only validates them.
 * No I/O, no Node or DOM APIs. Only the manifest's `donors` section is ever consulted.
 */
import type { TypedError } from '../errors.js';
import { sha256Hex } from '../hash/sha256.js';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
} from '../isobmff/index.js';

/** One segment of a manifest `donors` entry. `mdatSha256` is the SHA-256 of the first `mdat` payload. */
export interface DonorManifestSegment {
  file: string;
  bytes: number;
  mdatSha256: string;
}

/** Mirrors a `donors` entry of `packages/donors/assets/manifest.json`. */
export interface DonorManifestEntry {
  id: string;
  version: string;
  segmentDurationSec: number;
  videoTimescale: number;
  hasAudio: boolean;
  totalBytes: number;
  initBytes: number;
  initSha256: string;
  segments: DonorManifestSegment[];
  notes?: string;
}

/** Manifest as read by the host. Only `donors` is read; `samples` may be present and is ignored. */
export interface DonorManifest {
  schemaVersion: 1;
  donors: Record<string, DonorManifestEntry>;
  samples?: Record<string, unknown>;
}

/**
 * Expected hashes copied from the manifest by {@link loadDonorTemplate}, so the Grafter can
 * re-check the donor bytes at graft time without a manifest argument (Requirement 6.4).
 */
export interface DonorIntegrity {
  initSha256: string;
  /** One entry per segment, in order; `mdatSha256` is the SHA-256 of the first `mdat` payload. */
  segments: Array<{ file: string; mdatSha256: string }>;
}

export interface DonorTemplate {
  id: string;
  segmentDurationSec: number;
  videoTimescale: number;
  hasAudio: boolean;
  initBytes: Uint8Array;
  /** Full `.m4s` bytes (moof + mdat), in manifest order. */
  segments: Uint8Array[];
  /** Manifest hashes the bytes above were validated against; re-checked by the Grafter. */
  integrity: DonorIntegrity;
}

/** The ID is not in the `donors` section (including IDs that exist only under `samples`). */
export type UnknownDonorError = TypedError<'UnknownDonorError'> & { readonly donorId: string };

/** A donor file does not match the manifest. `file` is the manifest file name (e.g. `init.mp4`, `s2.m4s`). */
export type DonorIntegrityError = TypedError<'DonorIntegrityError'> & { readonly file: string };

export const DONOR_INIT_FILE = 'init.mp4';

function integrityError(file: string): DonorIntegrityError {
  return { kind: 'DonorIntegrityError', file };
}

/**
 * Build a {@link DonorTemplate} for `donorId` and verify every hash against the manifest:
 * the init segment SHA-256 and the SHA-256 of each segment's `mdat` payload.
 *
 * Returns `UnknownDonorError` for an unknown ID or an ID found only under `samples`, and
 * `DonorIntegrityError` naming the first offending file for a hash mismatch, an unparseable or
 * `mdat`-less segment, or a segment count that differs from the manifest. Never throws.
 */
export function loadDonorTemplate(
  manifest: DonorManifest,
  donorId: string,
  initBytes: Uint8Array,
  segmentBytes: Uint8Array[],
): DonorTemplate | UnknownDonorError | DonorIntegrityError {
  const donors = manifest.donors;
  // Own-property lookup so IDs such as "constructor" or "__proto__" cannot hit Object.prototype.
  const entry =
    typeof donors === 'object' && donors !== null && Object.prototype.hasOwnProperty.call(donors, donorId)
      ? donors[donorId]
      : undefined;
  if (entry === undefined || entry === null || typeof entry !== 'object') {
    return { kind: 'UnknownDonorError', donorId };
  }

  if (sha256Hex(initBytes) !== entry.initSha256) return integrityError(DONOR_INIT_FILE);

  const parsedInit = parseInitSegment(initBytes);
  if (isParseError(parsedInit)) return integrityError(DONOR_INIT_FILE);

  const expected = entry.segments;
  for (let i = 0; i < expected.length; i++) {
    const meta = expected[i]!;
    const bytes = segmentBytes[i];
    if (bytes === undefined) return integrityError(meta.file);

    const parsed = parseMediaSegment(bytes, parsedInit);
    if (isParseError(parsed)) return integrityError(meta.file);
    const payload = extractMdatPayloads(parsed, bytes)[0];
    if (payload === undefined) return integrityError(meta.file);
    if (sha256Hex(payload) !== meta.mdatSha256) return integrityError(meta.file);
  }
  if (segmentBytes.length > expected.length) {
    return integrityError(`segment[${expected.length}]`);
  }

  return {
    id: entry.id,
    segmentDurationSec: entry.segmentDurationSec,
    videoTimescale: entry.videoTimescale,
    hasAudio: entry.hasAudio,
    initBytes,
    segments: segmentBytes,
    integrity: {
      initSha256: entry.initSha256,
      segments: expected.map((s) => ({ file: s.file, mdatSha256: s.mdatSha256 })),
    },
  };
}

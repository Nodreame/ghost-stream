/**
 * Donor loading for the recipient MCP server (Requirements 23.7, 6.2).
 *
 * This is the ONLY file in the MCP server that touches `node:fs` for donor assets. Core performs no
 * I/O, so this host reads `manifest.json` and the donor files and hands the bytes to Core's
 * `loadDonorTemplate`, which validates every hash against the manifest.
 *
 * Only manifest entries under `donors` are ever read. Entries under `samples` (simulated
 * confidential streams) are never opened, and their IDs are rejected as unknown donors.
 *
 * Every function returns a `Result` and never throws.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  DONOR_INIT_FILE,
  loadDonorTemplate,
  type DonorIntegrityError,
  type DonorManifest,
  type DonorTemplate,
  type TypedError,
  type UnknownDonorError,
} from '@ghost-stream/core';

/** Environment variable that overrides the donor assets directory (used by tests). */
export const DONORS_DIR_ENV = 'GHOST_STREAM_DONORS_DIR';

/** The assets directory could not be located. */
export type DonorAssetsNotFoundError = TypedError<'DonorAssetsNotFoundError'> & {
  readonly message: string;
};

/** `manifest.json` is missing, unreadable, not JSON, or not shaped like a donor manifest. */
export type DonorManifestError = TypedError<'DonorManifestError'> & {
  readonly message: string;
};

/** A donor file named by the manifest could not be read. `file` is the manifest-relative name. */
export type DonorFileReadError = TypedError<'DonorFileReadError'> & {
  readonly donorId: string;
  readonly file: string;
};

export type DonorLoadError =
  | DonorAssetsNotFoundError
  | DonorManifestError
  | DonorFileReadError
  | UnknownDonorError
  | DonorIntegrityError;

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
const fail = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Manifest-supplied names become path segments, so only plain file or folder names are accepted. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Resolve the donor assets directory: explicit `dir`, then `GHOST_STREAM_DONORS_DIR`, then the
 * `assets` folder next to the resolved `@ghost-stream/donors/package.json`.
 */
export function resolveDonorsDir(dir?: string): Result<string, DonorAssetsNotFoundError> {
  if (dir !== undefined && dir !== '') return ok(dir);
  const fromEnv = process.env[DONORS_DIR_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return ok(fromEnv);
  try {
    const require = createRequire(import.meta.url);
    const pkgJson = require.resolve('@ghost-stream/donors/package.json');
    return ok(join(dirname(pkgJson), 'assets'));
  } catch {
    return fail({
      kind: 'DonorAssetsNotFoundError',
      message: `Could not resolve @ghost-stream/donors; set ${DONORS_DIR_ENV} to the donor assets directory.`,
    });
  }
}

/** Read a file into a standalone Uint8Array (not aliasing Node's shared Buffer pool). */
function readBytes(path: string): Uint8Array | undefined {
  try {
    const buf = readFileSync(path);
    return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  } catch {
    return undefined;
  }
}

function readManifest(assetsDir: string): Result<DonorManifest, DonorManifestError> {
  const bytes = readBytes(join(assetsDir, 'manifest.json'));
  if (bytes === undefined) {
    return fail({ kind: 'DonorManifestError', message: 'manifest.json could not be read.' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail({ kind: 'DonorManifestError', message: 'manifest.json is not valid JSON.' });
  }
  const m = parsed as { schemaVersion?: unknown; donors?: unknown } | null;
  if (
    typeof m !== 'object' ||
    m === null ||
    m.schemaVersion !== 1 ||
    typeof m.donors !== 'object' ||
    m.donors === null
  ) {
    return fail({
      kind: 'DonorManifestError',
      message: 'manifest.json does not have schemaVersion 1 and a donors section.',
    });
  }
  return ok(parsed as DonorManifest);
}

function hasDonor(manifest: DonorManifest, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(manifest.donors, id);
}

function loadOne(
  manifest: DonorManifest,
  assetsDir: string,
  donorId: string,
): Result<DonorTemplate, DonorLoadError> {
  // Own-property check on `donors` only: sample IDs and prototype names are never opened.
  if (!SAFE_NAME.test(donorId) || !hasDonor(manifest, donorId)) {
    return fail({ kind: 'UnknownDonorError', donorId });
  }
  const entry = manifest.donors[donorId];
  const segments = entry?.segments;
  if (!Array.isArray(segments)) {
    return fail({ kind: 'DonorManifestError', message: `Donor "${donorId}" has no segment list.` });
  }

  const dir = join(assetsDir, donorId);
  const initBytes = readBytes(join(dir, DONOR_INIT_FILE));
  if (initBytes === undefined) {
    return fail({ kind: 'DonorFileReadError', donorId, file: DONOR_INIT_FILE });
  }
  const segmentBytes: Uint8Array[] = [];
  for (const seg of segments) {
    const file = (seg as { file?: unknown } | null)?.file;
    if (typeof file !== 'string' || !SAFE_NAME.test(file)) {
      return fail({ kind: 'DonorManifestError', message: `Donor "${donorId}" lists an invalid segment file name.` });
    }
    const bytes = readBytes(join(dir, file));
    if (bytes === undefined) return fail({ kind: 'DonorFileReadError', donorId, file });
    segmentBytes.push(bytes);
  }

  const template = loadDonorTemplate(manifest, donorId, initBytes, segmentBytes);
  if ('kind' in template) return fail(template);
  return ok(template);
}

/**
 * Load every public donor listed under the manifest's `donors` section, verified through Core.
 * Returns the first error encountered; `samples` entries are never read.
 */
export function loadDonorTemplates(dir?: string): Result<Map<string, DonorTemplate>, DonorLoadError> {
  const resolved = resolveDonorsDir(dir);
  if (!resolved.ok) return resolved;
  const manifest = readManifest(resolved.value);
  if (!manifest.ok) return manifest;

  const templates = new Map<string, DonorTemplate>();
  for (const donorId of Object.keys(manifest.value.donors)) {
    const loaded = loadOne(manifest.value, resolved.value, donorId);
    if (!loaded.ok) return loaded;
    templates.set(donorId, loaded.value);
  }
  return ok(templates);
}

/**
 * Load one public donor by ID. Unknown IDs, including simulated-confidential sample IDs such as
 * `sample-confidential-board`, fail with `UnknownDonorError` without reading any asset file.
 */
export function loadDonor(donorId: string, dir?: string): Result<DonorTemplate, DonorLoadError> {
  const resolved = resolveDonorsDir(dir);
  if (!resolved.ok) return resolved;
  const manifest = readManifest(resolved.value);
  if (!manifest.ok) return manifest;
  return loadOne(manifest.value, resolved.value, donorId);
}

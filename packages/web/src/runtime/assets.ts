/**
 * Bundled static assets: donor/sample files, `manifest.json`, and the two pinned classic-script
 * `hls.js` builds (Requirements 16.11, 19.6, 20.1, 30.3, 30.7).
 *
 * Everything is bundled by Vite from the repository (`packages/donors/assets`, the pinned
 * `hls.js` / `hls-v16` packages) and delivered same-origin as `Uint8Array` bytes. Nothing here
 * calls `fetch` or `XMLHttpRequest`, so it works in `vite dev`, `vitest`, and the static build.
 * Each file is its own lazy chunk and is loaded on first use.
 *
 * Fallible functions never throw for expected failures; they return a typed error (`kind`).
 */
import type { DonorManifest, DonorManifestEntry, TypedError } from '@ghost-stream/core';

/** Ids of the three bundled donor and sample sets. */
export const ASSET_IDS = ['donor-video-2s', 'donor-av-beat', 'sample-confidential-board'] as const;
export type AssetId = (typeof ASSET_IDS)[number];

/** Pinned `hls.js` runtime versions (Requirement 20.1). */
export const RUNTIME_VERSIONS = ['1.6.13', '1.7.4'] as const;
export type RuntimeVersion = (typeof RUNTIME_VERSIONS)[number];

/** File names used as `runtimeBundle` keys for the Pack_Builder. */
export const RUNTIME_FILE_NAMES: Readonly<Record<RuntimeVersion, string>> = {
  '1.6.13': 'hls-1.6.13.min.js',
  '1.7.4': 'hls-1.7.4.min.js',
};

/** A requested bundled file does not exist. */
export type AssetNotFound = TypedError<'asset-not-found'> & { readonly path: string };
/** `manifest.json` is not a schemaVersion 1 manifest. */
export type ManifestInvalid = TypedError<'manifest-invalid'> & { readonly message: string };
/** The id is not one of {@link ASSET_IDS}. */
export type UnknownAsset = TypedError<'unknown-asset'> & { readonly id: string };
/** A pinned runtime file is unavailable (Requirement 16.12). */
export type RuntimeNotBundled = TypedError<'runtime-not-bundled'> & {
  readonly version: RuntimeVersion;
  readonly reason: string;
};

/** The bytes of one donor or sample set, ready for `loadDonorTemplate` or a Virtual_FS. */
export interface AssetFiles {
  readonly id: AssetId;
  readonly initBytes: Uint8Array;
  /** `.m4s` files in manifest order. */
  readonly segments: Uint8Array[];
  /** Every file of the set keyed by file name (`index.m3u8`, `init.mp4`, `s1.m4s`, ...). */
  readonly files: Readonly<Record<string, Uint8Array>>;
}

const ASSET_PREFIX = '../../../donors/assets/';

// Non-eager: each file becomes a separate lazy chunk, fetched from the same origin on first use.
const assetLoaders = import.meta.glob<Uint8Array>('../../../donors/assets/**/*', {
  query: '?bytes',
  import: 'default',
});

const assetCache = new Map<string, Promise<Uint8Array>>();

async function readAsset(relativePath: string): Promise<Uint8Array | AssetNotFound> {
  const loader = assetLoaders[ASSET_PREFIX + relativePath];
  if (loader === undefined) return { kind: 'asset-not-found', path: relativePath };
  let pending = assetCache.get(relativePath);
  if (pending === undefined) {
    pending = loader();
    assetCache.set(relativePath, pending);
  }
  try {
    return await pending;
  } catch {
    assetCache.delete(relativePath);
    return { kind: 'asset-not-found', path: relativePath };
  }
}

function isAssetId(id: string): id is AssetId {
  return (ASSET_IDS as readonly string[]).includes(id);
}

/** Loads and shape-checks the bundled `manifest.json` (schemaVersion 1, `donors` and `samples`). */
export async function loadManifestJson(): Promise<DonorManifest | AssetNotFound | ManifestInvalid> {
  const bytes = await readAsset('manifest.json');
  if ('kind' in bytes) return bytes;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { kind: 'manifest-invalid', message: 'manifest.json is not valid JSON' };
  }
  const candidate = parsed as Partial<DonorManifest> | null;
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    candidate.schemaVersion !== 1 ||
    typeof candidate.donors !== 'object' ||
    candidate.donors === null
  ) {
    return { kind: 'manifest-invalid', message: 'manifest.json must have schemaVersion 1 and a donors section' };
  }
  return candidate as DonorManifest;
}

/**
 * Loads every file of a donor (`donor-video-2s`, `donor-av-beat`) or the sample
 * (`sample-confidential-board`). Segment order follows the manifest.
 */
export async function loadDonorBytes(
  id: string,
): Promise<AssetFiles | UnknownAsset | AssetNotFound | ManifestInvalid> {
  if (!isAssetId(id)) return { kind: 'unknown-asset', id };
  const manifest = await loadManifestJson();
  if ('kind' in manifest) return manifest;

  const entry = (manifest.donors[id] ?? manifest.samples?.[id]) as DonorManifestEntry | undefined;
  if (entry === undefined || !Array.isArray(entry.segments)) {
    return { kind: 'manifest-invalid', message: `manifest.json has no entry for ${id}` };
  }

  const names = ['index.m3u8', 'init.mp4', ...entry.segments.map((s) => s.file)];
  const files: Record<string, Uint8Array> = {};
  for (const name of names) {
    const bytes = await readAsset(`${id}/${name}`);
    if ('kind' in bytes) return bytes;
    files[name] = bytes;
  }
  return {
    id,
    initBytes: files['init.mp4']!,
    segments: entry.segments.map((s) => files[s.file]!),
    files,
  };
}

// Literal specifiers so Vite can bundle each pinned classic-script build as its own lazy chunk.
const runtimeSources: Record<
  RuntimeVersion,
  { bytes: () => Promise<{ default: Uint8Array }>; url: () => Promise<{ default: string }> }
> = {
  '1.7.4': {
    bytes: () => import('hls.js/dist/hls.min.js?bytes'),
    url: () => import('hls.js/dist/hls.min.js?url'),
  },
  '1.6.13': {
    bytes: () => import('hls-v16/dist/hls.min.js?bytes'),
    url: () => import('hls-v16/dist/hls.min.js?url'),
  },
};

/** True when the min.js bytes contain the quoted `"<version>"` literal that `Hls.version` returns. */
export function runtimeBytesMatchVersion(bytes: Uint8Array, version: RuntimeVersion): boolean {
  return new TextDecoder('latin1').decode(bytes).includes(`"${version}"`);
}

function notBundled(version: RuntimeVersion, reason: string): RuntimeNotBundled {
  return { kind: 'runtime-not-bundled', version, reason };
}

/** Bytes of the pinned classic-script `hls.min.js` for `version`, for the Pack_Builder `runtimeBundle`. */
export async function loadRuntimeBytes(version: RuntimeVersion): Promise<Uint8Array | RuntimeNotBundled> {
  const source = runtimeSources[version];
  if (source === undefined) return notBundled(version, 'unknown runtime version');
  let bytes: Uint8Array;
  try {
    bytes = (await source.bytes()).default;
  } catch {
    return notBundled(version, 'runtime file is not part of this build');
  }
  if (bytes.length === 0) return notBundled(version, 'runtime file is empty');
  if (!runtimeBytesMatchVersion(bytes, version)) {
    return notBundled(version, `runtime file does not report version ${version}`);
  }
  return bytes;
}

/** Same-origin URL of the pinned classic-script build, for a live `<script src>` load. */
export async function loadRuntimeScriptUrl(version: RuntimeVersion): Promise<string | RuntimeNotBundled> {
  const source = runtimeSources[version];
  if (source === undefined) return notBundled(version, 'unknown runtime version');
  try {
    return (await source.url()).default;
  } catch {
    return notBundled(version, 'runtime file is not part of this build');
  }
}

/**
 * Both pinned runtimes keyed by {@link RUNTIME_FILE_NAMES}, ready for `buildPack`'s
 * `runtimeBundle`. Returns `runtime-not-bundled` if either is unavailable, so a pack is never
 * built with a half-populated runtime set.
 */
export async function loadRuntimeBundle(): Promise<Record<string, Uint8Array> | RuntimeNotBundled> {
  const bundle: Record<string, Uint8Array> = {};
  for (const version of RUNTIME_VERSIONS) {
    const bytes = await loadRuntimeBytes(version);
    if ('kind' in bytes) return bytes;
    bundle[RUNTIME_FILE_NAMES[version]] = bytes;
  }
  return bundle;
}

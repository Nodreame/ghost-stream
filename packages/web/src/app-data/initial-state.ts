/**
 * Startup data for the initial view (Requirements 18.2, 18.8, 16.12, 6.2).
 *
 * `buildInitialState()` builds, with no user interaction:
 *  - the built-in F1 ghost stream (`buildF1Recipe` grafted onto `donor-video-2s`),
 *  - the F1 patched stream (`applyCandidatePatch(..., 'F1')`, one `#EXT-X-DISCONTINUITY`),
 *  - the bundled `sample-confidential-board` as a Virtual_FS.
 *
 * Privacy boundary: the sample is a customer-side asset. Its bytes are only copied into a
 * Virtual_FS map. They never reach `graftGhostStream` or `loadDonorTemplate`, which receive the
 * public recipe and the public donor only (Architecture Invariant 1).
 *
 * Network boundary: all bytes come from bundled assets, so nothing here calls `fetch` or
 * `XMLHttpRequest` (Architecture Invariant 4).
 *
 * The VFS layout puts each set under its own folder (`sample/`, `ghost/`, `patched/`). The playlists
 * use relative URIs (`init.mp4`, `s1.m4s`, ...), so resolving them against `playlistUrl`
 * (`<set>/index.m3u8`) yields exactly the keys stored here.
 */
import { applyCandidatePatch, buildF1Recipe, graftGhostStream, isTypedError } from '@ghost-stream/core';
import type {
  GhostStreamOutput,
  GraftError,
  PatchError,
  TimelineRecipe,
} from '@ghost-stream/core';
import { loadDonorBytes } from '../runtime/assets';
import type { AssetNotFound, ManifestInvalid, UnknownAsset } from '../runtime/assets';
import { loadDonorTemplates } from './donors';
import type { DonorLoadError, DonorTemplates } from './donors';

/**
 * Local Virtual_FS shape: path -> bytes. Structurally identical to `VirtualFS` from
 * `src/virtual-fs/` (task 15.3), kept local so this module does not depend on it.
 */
export type VfsMap = Map<string, Uint8Array>;

export const SAMPLE_ASSET_ID = 'sample-confidential-board';
/** Label shown on the sample (the footage the sender claims is confidential). */
export const SAMPLE_LABEL = 'CONFIDENTIAL Q4 BOARD';

export const SAMPLE_DIR = 'sample';
export const GHOST_DIR = 'ghost';
export const PATCHED_DIR = 'patched';

/** Playlist path of each set inside its VFS. */
export const SAMPLE_PLAYLIST_URL = `${SAMPLE_DIR}/index.m3u8`;
export const GHOST_PLAYLIST_URL = `${GHOST_DIR}/index.m3u8`;
export const PATCHED_PLAYLIST_URL = `${PATCHED_DIR}/index.m3u8`;

export type InitialStateError = DonorLoadError | GraftError | PatchError;

export interface InitialState {
  /** The sample stream, laid out under `sample/`. Text files are UTF-8 bytes. */
  readonly sampleVfs: VfsMap;
  /** The F1 ghost (broken) stream under `ghost/`. */
  readonly ghostVfs: VfsMap;
  /** The F1 ghost with the single-variable candidate patch applied, under `patched/`. */
  readonly patchedVfs: VfsMap;
  readonly playlistUrls: {
    readonly sample: typeof SAMPLE_PLAYLIST_URL;
    readonly ghost: typeof GHOST_PLAYLIST_URL;
    readonly patched: typeof PATCHED_PLAYLIST_URL;
  };
  readonly sampleLabel: typeof SAMPLE_LABEL;
  readonly recipe: TimelineRecipe;
  readonly ghostOutput: GhostStreamOutput;
  readonly patchedOutput: GhostStreamOutput;
  readonly donors: DonorTemplates;
}

const encoder = new TextEncoder();

/**
 * Lays out a ghost output under `dir/`: `index.m3u8`, `init.mp4`, and one file per segment.
 * A `null` media segment (omitted on purpose, e.g. the F2 counter-example) gets no entry, so the
 * Virtual_Loader reports it as missing.
 */
export function ghostOutputToVfs(output: GhostStreamOutput, dir: string): VfsMap {
  const vfs: VfsMap = new Map();
  vfs.set(`${dir}/index.m3u8`, encoder.encode(output.playlistText));
  vfs.set(`${dir}/init.mp4`, output.initSegment);
  output.mediaSegments.forEach((bytes, i) => {
    if (bytes !== null) vfs.set(`${dir}/${output.segmentFileNames[i]!}`, bytes);
  });
  return vfs;
}

/** Loads the bundled sample into a VFS under `sample/`. Raw bytes are copied, not interpreted. */
export async function loadSampleVfs(): Promise<VfsMap | AssetNotFound | ManifestInvalid | UnknownAsset> {
  const set = await loadDonorBytes(SAMPLE_ASSET_ID);
  if (isTypedError(set)) return set as AssetNotFound | ManifestInvalid | UnknownAsset;
  const vfs: VfsMap = new Map();
  for (const [name, bytes] of Object.entries(set.files)) vfs.set(`${SAMPLE_DIR}/${name}`, bytes);
  return vfs;
}

/** Builds everything the initial view needs. Returns a typed error instead of throwing. */
export async function buildInitialState(): Promise<InitialState | InitialStateError> {
  const donors = await loadDonorTemplates();
  if (isTypedError(donors)) return donors as DonorLoadError;

  const recipe = buildF1Recipe();
  const donor = donors.byId[recipe.donorId as keyof DonorTemplates['byId']];
  if (donor === undefined) return { kind: 'UnknownDonorError', donorId: recipe.donorId };

  const ghostOutput = graftGhostStream(recipe, donor);
  if (isTypedError(ghostOutput)) return ghostOutput as GraftError;

  const patch = applyCandidatePatch(ghostOutput, 'F1');
  if (isTypedError(patch)) return patch as PatchError;

  const sampleVfs = await loadSampleVfs();
  if (isTypedError(sampleVfs)) return sampleVfs as AssetNotFound | ManifestInvalid | UnknownAsset;

  return {
    sampleVfs,
    ghostVfs: ghostOutputToVfs(ghostOutput, GHOST_DIR),
    patchedVfs: ghostOutputToVfs(patch.output, PATCHED_DIR),
    playlistUrls: {
      sample: SAMPLE_PLAYLIST_URL,
      ghost: GHOST_PLAYLIST_URL,
      patched: PATCHED_PLAYLIST_URL,
    },
    sampleLabel: SAMPLE_LABEL,
    recipe,
    ghostOutput,
    patchedOutput: patch.output,
    donors,
  };
}

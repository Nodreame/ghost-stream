/**
 * Donor template loading for the web app (Requirements 18.2, 6.2).
 *
 * Reads the bundled `manifest.json` and the donor bytes through `runtime/assets.ts` (no `fetch`, no
 * `XMLHttpRequest`) and builds Core `DonorTemplate`s with `loadDonorTemplate`, which verifies every
 * SHA-256 against the manifest. Only ids from the manifest `donors` section are loaded. The
 * `sample-confidential-board` set is a customer-side asset and never goes through this module.
 *
 * Nothing here throws for an expected failure; every failure is returned as a typed error.
 */
import { isTypedError, loadDonorTemplate } from '@ghost-stream/core';
import type { DonorManifest, DonorTemplate, DonorIntegrityError, UnknownDonorError } from '@ghost-stream/core';
import { loadDonorBytes, loadManifestJson } from '../runtime/assets';
import type { AssetNotFound, ManifestInvalid, UnknownAsset } from '../runtime/assets';

/** Public donors the app loads at startup. `donor-av-beat` backs F3, `donor-video-2s` backs F1/F2/F4/F5. */
export const DONOR_IDS = ['donor-video-2s', 'donor-av-beat'] as const;
export type DonorId = (typeof DONOR_IDS)[number];

/** Errors surfaced while loading assets or building donor templates. */
export type DonorLoadError =
  | AssetNotFound
  | ManifestInvalid
  | UnknownAsset
  | UnknownDonorError
  | DonorIntegrityError;

export interface DonorTemplates {
  readonly manifest: DonorManifest;
  readonly byId: Readonly<Record<DonorId, DonorTemplate>>;
}

/** Loads the manifest and builds a verified `DonorTemplate` for every id in {@link DONOR_IDS}. */
export async function loadDonorTemplates(): Promise<DonorTemplates | DonorLoadError> {
  const manifest = await loadManifestJson();
  if (isTypedError(manifest)) return manifest as AssetNotFound | ManifestInvalid;

  const built: Partial<Record<DonorId, DonorTemplate>> = {};
  for (const id of DONOR_IDS) {
    const bytes = await loadDonorBytes(id);
    if (isTypedError(bytes)) return bytes as AssetNotFound | ManifestInvalid | UnknownAsset;
    const template = loadDonorTemplate(manifest, id, bytes.initBytes, bytes.segments);
    if (isTypedError(template)) return template as UnknownDonorError | DonorIntegrityError;
    built[id] = template;
  }
  return { manifest, byId: built as Record<DonorId, DonorTemplate> };
}

/**
 * Test-only donor fixture loader.
 *
 * Reads packages/donors/assets/manifest.json and the donor/sample files with `node:fs`
 * so tests can build DonorTemplates without any I/O inside Core (never import this from `src/`).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FixtureManifestSegment {
  file: string;
  bytes: number;
  mdatSha256: string;
}

export interface FixtureManifestEntry {
  id: string;
  version: string;
  segmentDurationSec: number;
  videoTimescale: number;
  hasAudio: boolean;
  totalBytes: number;
  initBytes: number;
  initSha256: string;
  segments: FixtureManifestSegment[];
  notes?: string;
}

export interface FixtureManifest {
  schemaVersion: 1;
  donors: Record<string, FixtureManifestEntry>;
  samples: Record<string, FixtureManifestEntry>;
}

/** One asset folder (a `donors` or `samples` entry) with its bytes loaded. */
export interface FixtureAsset {
  id: string;
  segmentDurationSec: number;
  videoTimescale: number;
  hasAudio: boolean;
  entry: FixtureManifestEntry;
  initBytes: Uint8Array;
  /** Full `.m4s` bytes (moof + mdat), in manifest order. */
  segments: Uint8Array[];
}

export interface DonorFixtures {
  manifest: FixtureManifest;
  /** Public donors, keyed by donor ID. Shape is assignable to Core's `DonorTemplate`. */
  donors: Record<string, FixtureAsset>;
  /** Simulated confidential samples, keyed by ID. Never to be given to the Grafter as a donor. */
  samples: Record<string, FixtureAsset>;
}

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute path of `packages/donors/assets`. */
export const DONOR_ASSETS_DIR = resolve(HELPERS_DIR, '../../../donors/assets');

function readBytes(path: string): Uint8Array {
  const buf = readFileSync(path);
  // Copy into a standalone Uint8Array so it does not alias Node's shared Buffer pool.
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function loadAsset(entry: FixtureManifestEntry): FixtureAsset {
  const dir = join(DONOR_ASSETS_DIR, entry.id);
  return {
    id: entry.id,
    segmentDurationSec: entry.segmentDurationSec,
    videoTimescale: entry.videoTimescale,
    hasAudio: entry.hasAudio,
    entry,
    initBytes: readBytes(join(dir, 'init.mp4')),
    segments: entry.segments.map((s) => readBytes(join(dir, s.file))),
  };
}

function loadSection(section: Record<string, FixtureManifestEntry>): Record<string, FixtureAsset> {
  const out: Record<string, FixtureAsset> = {};
  for (const [key, entry] of Object.entries(section)) {
    out[key] = loadAsset(entry);
  }
  return out;
}

let cached: DonorFixtures | undefined;

/** Load (and memoize) the manifest plus every donor and sample file from disk. */
export function loadDonorFixtures(): DonorFixtures {
  if (cached) return cached;
  const manifest = JSON.parse(
    readFileSync(join(DONOR_ASSETS_DIR, 'manifest.json'), 'utf8'),
  ) as FixtureManifest;
  cached = {
    manifest,
    donors: loadSection(manifest.donors),
    samples: loadSection(manifest.samples),
  };
  return cached;
}

/** Convenience: a single public donor by ID; throws if the ID is not in `donors`. */
export function getDonorFixture(id: string): FixtureAsset {
  const asset = loadDonorFixtures().donors[id];
  if (!asset) throw new Error(`Unknown donor fixture: ${id}`);
  return asset;
}

/** Convenience: a single simulated confidential sample by ID; throws if not in `samples`. */
export function getSampleFixture(id: string): FixtureAsset {
  const asset = loadDonorFixtures().samples[id];
  if (!asset) throw new Error(`Unknown sample fixture: ${id}`);
  return asset;
}

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { graftGhostStream } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { sha256Hex } from '../src/hash/sha256.js';
import { generateLauncher } from '../src/launcher.js';
import {
  PACK_BROKEN_PLAYLIST,
  PACK_LAUNCHER_FILE,
  PACK_MANIFEST_FILE,
  PACK_PATCHED_PLAYLIST,
  PACK_COMPRESSION_LEVEL,
  PACK_MTIME_FIELDS,
  PACK_RECIPE_FILE,
  buildPack,
  extractPack,
  packRuntimePath,
  packSegmentPath,
} from '../src/pack.js';
import type { BuildPackInput, ExtractedPack, PackAllowlistError, PackManifest, SenderExpectation } from '../src/pack.js';
import { applyCandidatePatch } from '../src/patch.js';
import { buildF1Recipe } from '../src/presets/f1.js';
import { buildF2CounterExampleRecipe } from '../src/presets/f2.js';
import { verifyProvenance } from '../src/provenance.js';
import { canonicalRecipeJson } from '../src/recipe/index.js';
import type { TimelineRecipe } from '../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from './helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const out = graftGhostStream(recipe, donorTemplate(recipe.donorId));
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out)}`);
  return out;
}

const SENDER: SenderExpectation = {
  schemaVersion: 1,
  structuralPredictions: [{ faultExperiment: 'F1', prediction: 'hole in [2.00, 3.25)' }],
  senderObservations: [{ evidenceLayer: 'player', record: { z: 1n, a: [2, { y: 1, b: 2 }] } }],
};

const STUB_RUNTIME: Record<string, Uint8Array> = {
  'hls.min.js': Uint8Array.from([1, 2, 3, 4]),
  'hls-v16.min.js': Uint8Array.from([5, 6, 7]),
  'lib/extra.js': Uint8Array.from([9]),
};

function f1Input(runtimeBundle?: Record<string, Uint8Array>): BuildPackInput {
  const recipe = buildF1Recipe();
  const broken = graft(recipe);
  const patched = applyCandidatePatch(broken, 'F1');
  if ('kind' in patched) throw new Error('patch failed');
  const report = verifyProvenance(broken, recipe, donorTemplate(recipe.donorId));
  return { recipe, broken, patched: patched.output, report, senderExpectation: SENDER, runtimeBundle };
}

function build(input: BuildPackInput): Uint8Array {
  const out = buildPack(input);
  if ('kind' in out) throw new Error(`buildPack failed: ${JSON.stringify(out)}`);
  return out;
}

function extract(zip: Uint8Array): ExtractedPack {
  const out = extractPack(zip);
  if ('kind' in out) throw new Error(`extractPack failed: ${JSON.stringify(out)}`);
  return out;
}

function expectAllowlistError(zip: Uint8Array, entry: string): PackAllowlistError {
  const out = extractPack(zip);
  expect(out).toMatchObject({ kind: 'PackAllowlistError', entry });
  return out as PackAllowlistError;
}

/** Same ZIP options as `buildPack`, so a tamper test changes only what it means to change. */
function rezip(files: Record<string, Uint8Array>): Uint8Array {
  const f = PACK_MTIME_FIELDS;
  const mtime = new Date(f.year, f.month, f.day, f.hour, f.minute, f.second);
  const zippable: Zippable = {};
  for (const path of Object.keys(files).sort()) {
    zippable[path] = [files[path] as Uint8Array, { level: PACK_COMPRESSION_LEVEL, mtime }];
  }
  return zipSync(zippable, { level: PACK_COMPRESSION_LEVEL, mtime });
}

/** Rewrites `launcher.html` and its manifest listing, so only the launcher check can object. */
function withLauncher(zip: Uint8Array, edit: (html: string) => string): Uint8Array {
  const files = unzipSync(zip);
  const launcher = strToU8(edit(strFromU8(files[PACK_LAUNCHER_FILE]!)));
  files[PACK_LAUNCHER_FILE] = launcher;
  const pm = JSON.parse(strFromU8(files[PACK_MANIFEST_FILE]!)) as PackManifest;
  const entry = pm.files.find((f) => f.path === PACK_LAUNCHER_FILE)!;
  entry.bytes = launcher.length;
  entry.sha256 = sha256Hex(launcher);
  files[PACK_MANIFEST_FILE] = strToU8(`${JSON.stringify(pm, null, 2)}\n`);
  return rezip(files);
}

function rebuild(extracted: ExtractedPack, withRuntime: boolean): Uint8Array {
  const broken = graft(extracted.recipe);
  const patched = applyCandidatePatch(broken, extracted.recipe.faultExperiment, { segmentIndex: 1 });
  if ('kind' in patched) throw new Error('patch failed');
  return build({
    recipe: extracted.recipe,
    broken,
    patched: patched.output,
    report: extracted.report,
    senderExpectation: extracted.senderExpectation,
    runtimeBundle: withRuntime ? extracted.runtime : undefined,
  });
}

describe('extractPack: round trip', () => {
  it.each([
    ['without a runtime bundle', undefined],
    ['with a runtime bundle', STUB_RUNTIME],
  ])('returns the recipe and runtime entries, and rebuilding reproduces the ZIP byte-for-byte (%s)', (_name, bundle) => {
    const input = f1Input(bundle);
    const zip = build(input);
    const extracted = extract(zip);

    expect(canonicalRecipeJson(extracted.recipe)).toBe(canonicalRecipeJson(input.recipe));
    expect(Object.keys(extracted.runtime).sort()).toEqual(Object.keys(bundle ?? {}).sort());
    for (const [key, bytes] of Object.entries(bundle ?? {})) expect(extracted.runtime[key]).toEqual(bytes);
    expect(extracted.manifest.runtime.bundled).toBe(bundle !== undefined);
    expect(extracted.senderExpectation).toEqual({
      schemaVersion: 1,
      structuralPredictions: SENDER.structuralPredictions,
      senderObservations: [{ evidenceLayer: 'player', record: { a: [2, { b: 2, y: 1 }], z: '1' } }],
    });

    expect(extracted.brokenFiles.playlistText).toBe(input.broken.playlistText);
    expect(extracted.patchedFiles.playlistText).toBe(input.patched.playlistText);
    expect(extracted.brokenFiles.initSegment).toEqual(input.broken.initSegment);
    expect(extracted.brokenFiles.segmentFileNames).toEqual(input.broken.segmentFileNames);
    expect(extracted.brokenFiles.mediaSegments).toEqual(input.broken.mediaSegments);
    expect(extracted.patchedFiles.mediaSegments).toEqual(input.patched.mediaSegments);

    expect(rebuild(extracted, true)).toEqual(zip);
  });

  it('round-trips a pack with an omitted segment (F2 counter-example), keeping a null slot', () => {
    const recipe = buildF2CounterExampleRecipe(1);
    const broken = graft(recipe);
    const patched = applyCandidatePatch(broken, 'F2', { segmentIndex: 1 });
    if ('kind' in patched) throw new Error('patch failed');
    const report = verifyProvenance(broken, recipe, donorTemplate(recipe.donorId));
    const zip = build({ recipe, broken, patched: patched.output, report, senderExpectation: SENDER });
    const extracted = extract(zip);
    expect(extracted.brokenFiles.mediaSegments).toEqual(broken.mediaSegments);
    expect(extracted.brokenFiles.mediaSegments.some((s) => s === null)).toBe(true);
    expect(rebuild(extracted, false)).toEqual(zip);
  });

  it('treats a pack built with an empty runtime bundle as unbundled and returns {}', () => {
    const extracted = extract(build(f1Input({})));
    expect(extracted.runtime).toEqual({});
    expect(extracted.manifest.runtime).toEqual({ bundled: false, files: [] });
  });
});

describe('extractPack: allowlist', () => {
  const base = (): Record<string, Uint8Array> => unzipSync(build(f1Input(STUB_RUNTIME)));

  it.each([
    'udta.bin',
    'customer/video.mp4',
    'meta/info.json',
    'broken/extra.txt',
    'broken/s01.m4s',
    'broken/sub/s1.m4s',
    'patched/udta',
    '../x',
    '/abs.txt',
    'broken\\s1.m4s',
    'runtime/../x.js',
    'runtime/a//b.js',
    'runtime/',
    'runtime/dir/',
    'RECIPE.json',
  ])('rejects the extra entry %j and names it', (name) => {
    const files = base();
    files[name] = Uint8Array.of(1, 2, 3);
    expectAllowlistError(rezip(files), name);
  });

  it('rejects an entry that is outside the allowlist even if it is only a nested copy of an allowed name', () => {
    const files = base();
    files['x/recipe.json'] = files[PACK_RECIPE_FILE]!;
    expectAllowlistError(rezip(files), 'x/recipe.json');
  });

  it('names a required entry that is missing', () => {
    for (const path of [PACK_MANIFEST_FILE, PACK_RECIPE_FILE, PACK_LAUNCHER_FILE, PACK_BROKEN_PLAYLIST]) {
      const files = base();
      delete files[path];
      expectAllowlistError(rezip(files), path);
    }
  });

  it('names a segment entry the manifest lists but the pack lacks, and one the pack has but the manifest lacks', () => {
    const input = f1Input();
    const segment = packSegmentPath('broken', input.broken.segmentFileNames[1]!);
    const missing = base();
    delete missing[segment];
    expectAllowlistError(rezip(missing), segment);

    const extra = base();
    extra[packSegmentPath('broken', 's9.m4s')] = extra[segment]!;
    expectAllowlistError(rezip(extra), packSegmentPath('broken', 's9.m4s'));
  });
});

describe('extractPack: integrity', () => {
  const input = f1Input(STUB_RUNTIME);
  const zip = build(input);
  const segment = packSegmentPath('patched', input.patched.segmentFileNames[2]!);

  it('rejects a segment whose mdat payload was changed, naming the segment', () => {
    const files = unzipSync(zip);
    const bytes = Uint8Array.from(files[segment]!);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff; // last byte belongs to the mdat payload
    files[segment] = bytes;
    const err = expectAllowlistError(rezip(files), segment);
    expect(err.message).toContain('mdat');
  });

  it('rejects a manifest whose recorded mdat hash differs from the segment', () => {
    const files = unzipSync(zip);
    const pm = JSON.parse(strFromU8(files[PACK_MANIFEST_FILE]!)) as PackManifest;
    pm.files.find((f) => f.path === segment)!.mdatSha256 = '0'.repeat(64);
    files[PACK_MANIFEST_FILE] = strToU8(`${JSON.stringify(pm, null, 2)}\n`);
    const err = expectAllowlistError(rezip(files), segment);
    expect(err.message).toContain('mdat');
  });

  it('rejects a changed playlist, naming it', () => {
    const files = unzipSync(zip);
    files[PACK_PATCHED_PLAYLIST] = strToU8(`${strFromU8(files[PACK_PATCHED_PLAYLIST]!)}# tampered\n`);
    expectAllowlistError(rezip(files), PACK_PATCHED_PLAYLIST);
  });

  it('rejects a changed runtime entry, naming it', () => {
    const files = unzipSync(zip);
    files[packRuntimePath('hls.min.js')] = Uint8Array.of(1, 2, 3, 5);
    const err = expectAllowlistError(rezip(files), packRuntimePath('hls.min.js'));
    expect(err.message).toContain('SHA-256');
  });

  it('rejects a runtime entry whose size differs from the manifest, and one that is not listed', () => {
    const resized = unzipSync(zip);
    resized[packRuntimePath('lib/extra.js')] = Uint8Array.of(9, 9);
    expectAllowlistError(rezip(resized), packRuntimePath('lib/extra.js'));

    const unlisted = unzipSync(zip);
    unlisted[packRuntimePath('new.js')] = Uint8Array.of(1);
    expectAllowlistError(rezip(unlisted), packRuntimePath('new.js'));
  });

  it('rejects a runtime entry the manifest lists but the pack lacks', () => {
    const files = unzipSync(zip);
    delete files[packRuntimePath('lib/extra.js')];
    expectAllowlistError(rezip(files), packRuntimePath('lib/extra.js'));
  });

  it('rejects a manifest that is not valid JSON, naming pack-manifest.json', () => {
    const files = unzipSync(zip);
    files[PACK_MANIFEST_FILE] = strToU8('{not json');
    expectAllowlistError(rezip(files), PACK_MANIFEST_FILE);
  });

  it('rejects a recipe that is not valid, naming recipe.json', () => {
    const files = unzipSync(zip);
    files[PACK_RECIPE_FILE] = strToU8('{"schemaVersion":2}');
    // The manifest still lists the old recipe bytes, so the hash check names recipe.json first.
    expectAllowlistError(rezip(files), PACK_RECIPE_FILE);
  });
});

describe('extractPack: launcher', () => {
  const input = f1Input(STUB_RUNTIME);
  const zip = build(input);

  it('rejects a launcher whose embedded donor segment differs from the segment entry, naming launcher.html', () => {
    const files = unzipSync(zip);
    const target = packSegmentPath('broken', input.broken.segmentFileNames[1]!);
    const altered = Uint8Array.from(files[target]!);
    altered[altered.length - 1] = altered[altered.length - 1]! ^ 0x01;
    const launcherSegments: Record<string, Uint8Array> = {};
    for (const path of Object.keys(files)) {
      if (path.endsWith('.m4s') || path.endsWith('.mp4')) launcherSegments[path] = files[path]!;
    }
    launcherSegments[target] = altered;
    const forged = generateLauncher({
      recipe: strFromU8(files[PACK_RECIPE_FILE]!),
      playlists: {
        [PACK_BROKEN_PLAYLIST]: strFromU8(files[PACK_BROKEN_PLAYLIST]!),
        [PACK_PATCHED_PLAYLIST]: strFromU8(files[PACK_PATCHED_PLAYLIST]!),
      },
      segments: launcherSegments,
      runtimeKeys: Object.keys(STUB_RUNTIME),
    });
    if (typeof forged !== 'string') throw new Error('launcher generation failed');
    const err = expectAllowlistError(withLauncher(zip, () => forged), PACK_LAUNCHER_FILE);
    expect(err.message).toContain(target);
  });

  it('rejects a launcher with no embedded data', () => {
    expectAllowlistError(
      withLauncher(zip, (html) => html.replace('window.__GHOST_PACK__ = ', 'window.__OTHER__ = ')),
      PACK_LAUNCHER_FILE,
    );
  });

  it('rejects a launcher whose script was modified, even though its embedded segments are intact', () => {
    const err = expectAllowlistError(
      withLauncher(zip, (html) => html.replace("'use strict';", "'use strict'; /* injected */")),
      PACK_LAUNCHER_FILE,
    );
    expect(err.message).toContain('fresh rendering');
  });

  it('rejects a launcher that was changed without updating the manifest, naming launcher.html', () => {
    const files = unzipSync(zip);
    files[PACK_LAUNCHER_FILE] = strToU8(`${strFromU8(files[PACK_LAUNCHER_FILE]!)}<!-- x -->`);
    expectAllowlistError(rezip(files), PACK_LAUNCHER_FILE);
  });
});

describe('extractPack: unreadable input', () => {
  const zip = build(f1Input());

  it('returns a typed error, without throwing, for corrupt or truncated ZIP bytes', () => {
    const garbage = Uint8Array.from({ length: 200 }, (_, i) => (i * 37 + 11) & 0xff);
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      garbage,
      zip.subarray(0, zip.length - 10),
      zip.subarray(0, Math.floor(zip.length / 2)),
      strToU8('PK\u0003\u0004 not really a zip'),
    ];
    for (const bytes of cases) {
      let out: unknown;
      expect(() => {
        out = extractPack(bytes);
      }).not.toThrow();
      expect(out).toMatchObject({ kind: 'PackAllowlistError', entry: expect.any(String), message: expect.any(String) });
    }
  });

  it('returns a typed error when the compressed data of an entry is corrupt', () => {
    const corrupt = Uint8Array.from(zip);
    // Local header of the first entry: 30 bytes + name + extra, then deflate data.
    const view = new DataView(corrupt.buffer);
    const dataStart = 30 + view.getUint16(26, true) + view.getUint16(28, true);
    for (let i = 0; i < 16; i++) corrupt[dataStart + i] = 0xff;
    let out: unknown;
    expect(() => {
      out = extractPack(corrupt);
    }).not.toThrow();
    expect(out).toMatchObject({ kind: 'PackAllowlistError' });
  });
});

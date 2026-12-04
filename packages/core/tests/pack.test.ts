import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { graftGhostStream } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { sha256Hex } from '../src/hash/sha256.js';
import { decodeLauncherSegments } from '../src/launcher.js';
import {
  PACK_BROKEN_INIT,
  PACK_BROKEN_PLAYLIST,
  PACK_LAUNCHER_FILE,
  PACK_MANIFEST_FILE,
  PACK_PATCHED_INIT,
  PACK_PATCHED_PLAYLIST,
  PACK_RECIPE_FILE,
  PACK_REPORT_FILE,
  PACK_SENDER_EXPECTATION_FILE,
  buildPack,
  packRuntimePath,
  packSegmentPath,
} from '../src/pack.js';
import type { BuildPackInput, PackInputError, PackManifest, SenderExpectation } from '../src/pack.js';
import { applyCandidatePatch } from '../src/patch.js';
import { buildF1Recipe } from '../src/presets/f1.js';
import { buildF2CounterExampleRecipe } from '../src/presets/f2.js';
import { renderReportJson, verifyProvenance } from '../src/provenance.js';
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

function f1Input(overrides: Partial<BuildPackInput> = {}): BuildPackInput {
  const recipe = buildF1Recipe();
  const broken = graft(recipe);
  const patched = applyCandidatePatch(broken, 'F1');
  if ('kind' in patched) throw new Error('patch failed');
  const report = verifyProvenance(broken, recipe, donorTemplate(recipe.donorId));
  return { recipe, broken, patched: patched.output, report, senderExpectation: SENDER, ...overrides };
}

const STUB_RUNTIME: Record<string, Uint8Array> = {
  'hls.min.js': Uint8Array.from([1, 2, 3, 4]),
  'hls-v16.min.js': Uint8Array.from([5, 6, 7]),
  'lib/extra.js': Uint8Array.from([9]),
};

function build(input: BuildPackInput): Uint8Array {
  const out = buildPack(input);
  if ('kind' in out) throw new Error(`buildPack failed: ${JSON.stringify(out)}`);
  return out;
}

const text = (b: Uint8Array | undefined): string => new TextDecoder().decode(b);

/** ZIP entry names in central-directory order, with their DOS time and date. */
function centralDirectory(zip: Uint8Array): Array<{ name: string; time: number; date: number }> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const entries: Array<{ name: string; time: number; date: number }> = [];
  let eocd = zip.length - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  for (let i = 0; i < count; i++) {
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    entries.push({
      name: text(zip.subarray(p + 46, p + 46 + nameLength)),
      time: view.getUint16(p + 12, true),
      date: view.getUint16(p + 14, true),
    });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const names = (zip: Uint8Array): string[] => centralDirectory(zip).map((e) => e.name);

describe('buildPack: contents', () => {
  it('writes exactly the fixed pack paths, in sorted order, with no runtime entry when the bundle is omitted', () => {
    const input = f1Input();
    const zip = build(input);
    const expected = [
      PACK_BROKEN_INIT,
      PACK_BROKEN_PLAYLIST,
      ...input.broken.segmentFileNames.map((n) => packSegmentPath('broken', n)),
      PACK_LAUNCHER_FILE,
      PACK_REPORT_FILE,
      PACK_MANIFEST_FILE,
      PACK_PATCHED_INIT,
      PACK_PATCHED_PLAYLIST,
      ...input.patched.segmentFileNames.map((n) => packSegmentPath('patched', n)),
      PACK_RECIPE_FILE,
      PACK_SENDER_EXPECTATION_FILE,
    ].sort();
    expect(names(zip)).toEqual(expected);
    expect(names(zip)).toHaveLength(2 * (2 + 4) + 5);
    expect(names(zip).some((n) => n.startsWith('runtime/'))).toBe(false);
  });

  it('stores the playlists, segments, canonical recipe, report, and sender expectation byte-for-byte', () => {
    const input = f1Input();
    const files = unzipSync(build(input));
    expect(text(files[PACK_BROKEN_PLAYLIST])).toBe(input.broken.playlistText);
    expect(text(files[PACK_PATCHED_PLAYLIST])).toBe(input.patched.playlistText);
    expect(text(files[PACK_BROKEN_PLAYLIST])).not.toBe(text(files[PACK_PATCHED_PLAYLIST]));
    expect(files[PACK_BROKEN_INIT]).toEqual(input.broken.initSegment);
    input.broken.mediaSegments.forEach((bytes, i) => {
      expect(files[packSegmentPath('broken', input.broken.segmentFileNames[i]!)]).toEqual(bytes);
    });
    input.patched.mediaSegments.forEach((bytes, i) => {
      expect(files[packSegmentPath('patched', input.patched.segmentFileNames[i]!)]).toEqual(bytes);
    });
    expect(text(files[PACK_RECIPE_FILE])).toBe(canonicalRecipeJson(input.recipe));
    expect(text(files[PACK_REPORT_FILE])).toBe(renderReportJson(input.report));
  });

  it('keeps the Sender_Expectation in its own entry, canonical, and out of the recipe and launcher', () => {
    const files = unzipSync(build(f1Input()));
    const raw = text(files[PACK_SENDER_EXPECTATION_FILE]);
    expect(raw.endsWith('\n')).toBe(true);
    expect(JSON.parse(raw)).toEqual({
      schemaVersion: 1,
      senderObservations: [{ evidenceLayer: 'player', record: { a: [2, { b: 2, y: 1 }], z: '1' } }],
      structuralPredictions: [{ faultExperiment: 'F1', prediction: 'hole in [2.00, 3.25)' }],
    });
    expect(raw.indexOf('"a"')).toBeLessThan(raw.indexOf('"z"'));
    for (const other of [PACK_RECIPE_FILE, PACK_LAUNCHER_FILE, PACK_BROKEN_PLAYLIST]) {
      expect(text(files[other])).not.toContain('hole in');
    }
  });

  it('records mdat hashes of the segments that equal the donor manifest, and a matching sha256 per file', () => {
    const input = f1Input();
    const files = unzipSync(build(input));
    const pm = JSON.parse(text(files[PACK_MANIFEST_FILE])) as PackManifest;
    const donor = manifest.donors[input.broken.donorId]!;
    expect(pm.schemaVersion).toBe(1);
    expect(pm.segments.broken).toEqual(input.broken.segmentFileNames.map((n) => packSegmentPath('broken', n)));
    expect(pm.files.map((f) => f.path)).toEqual([...pm.files.map((f) => f.path)].sort());
    expect(pm.files.map((f) => f.path)).not.toContain(PACK_MANIFEST_FILE);
    for (const f of pm.files) {
      expect(f.bytes).toBe(files[f.path]!.length);
      expect(f.sha256).toBe(sha256Hex(files[f.path]!));
    }
    for (const side of ['broken', 'patched'] as const) {
      input[side].segmentFileNames.forEach((name, i) => {
        const entry = pm.files.find((f) => f.path === packSegmentPath(side, name))!;
        expect(entry.mdatSha256).toBe(donor.segments[i]!.mdatSha256);
      });
    }
    expect(pm.files.find((f) => f.path === PACK_RECIPE_FILE)!.mdatSha256).toBeUndefined();
  });

  it('omits the entry of an omitted segment (F2 counter-example) and its manifest listing', () => {
    const recipe = buildF2CounterExampleRecipe(1);
    const broken = graft(recipe);
    const missing = broken.mediaSegments.findIndex((s) => s === null);
    expect(missing).toBeGreaterThanOrEqual(0);
    const patched = applyCandidatePatch(broken, 'F2', { segmentIndex: 1 });
    if ('kind' in patched) throw new Error('patch failed');
    const report = verifyProvenance(broken, recipe, donorTemplate(recipe.donorId));
    const zip = build({ recipe, broken, patched: patched.output, report, senderExpectation: SENDER });
    const missingPath = packSegmentPath('broken', broken.segmentFileNames[missing]!);
    expect(names(zip)).not.toContain(missingPath);
    const pm = JSON.parse(text(unzipSync(zip)[PACK_MANIFEST_FILE])) as PackManifest;
    expect(pm.segments.broken).not.toContain(missingPath);
    expect(pm.segments.broken).toHaveLength(broken.mediaSegments.length - 1);
  });
});

describe('buildPack: runtime bundle', () => {
  it('records bundled:false with no files, and no runtime entry, when the bundle is omitted or empty', () => {
    for (const runtimeBundle of [undefined, {}]) {
      const zip = build(f1Input({ runtimeBundle }));
      const pm = JSON.parse(text(unzipSync(zip)[PACK_MANIFEST_FILE])) as PackManifest;
      expect(pm.runtime).toEqual({ bundled: false, files: [] });
      expect(names(zip).some((n) => n.startsWith('runtime/'))).toBe(false);
    }
    expect(build(f1Input({ runtimeBundle: {} }))).toEqual(build(f1Input()));
  });

  it('writes one runtime/<key> entry per key and lists them by sorted path with size and SHA-256', () => {
    const zip = build(f1Input({ runtimeBundle: STUB_RUNTIME }));
    const files = unzipSync(zip);
    const keys = Object.keys(STUB_RUNTIME);
    expect(names(zip).filter((n) => n.startsWith('runtime/'))).toEqual(keys.map(packRuntimePath).sort());
    for (const key of keys) expect(files[packRuntimePath(key)]).toEqual(STUB_RUNTIME[key]);
    const pm = JSON.parse(text(files[PACK_MANIFEST_FILE])) as PackManifest;
    expect(pm.runtime.bundled).toBe(true);
    expect(pm.runtime.files).toEqual(
      keys
        .map(packRuntimePath)
        .sort()
        .map((path) => {
          const bytes = STUB_RUNTIME[path.slice('runtime/'.length)]!;
          return { path, bytes: bytes.length, sha256: sha256Hex(bytes) };
        }),
    );
  });

  it('adds runtime <script src> tags to the launcher only when bundled', () => {
    const plain = text(unzipSync(build(f1Input()))[PACK_LAUNCHER_FILE]);
    expect(plain).not.toContain('<script src=');
    expect(plain).toContain('player runtime not bundled');
    const bundled = text(unzipSync(build(f1Input({ runtimeBundle: STUB_RUNTIME })))[PACK_LAUNCHER_FILE]);
    expect([...bundled.matchAll(/<script src="([^"]*)"/g)].map((m) => m[1])).toEqual([
      'runtime/hls-v16.min.js',
      'runtime/hls.min.js',
      'runtime/lib/extra.js',
    ]);
    expect(bundled).not.toContain('player runtime not bundled');
  });

  it('embeds every stored segment in the launcher with identical bytes', () => {
    const input = f1Input();
    const files = unzipSync(build(input));
    const embedded = decodeLauncherSegments(text(files[PACK_LAUNCHER_FILE]));
    if ('kind' in embedded) throw new Error(embedded.message);
    const stored = Object.keys(files).filter((n) => n.endsWith('.m4s') || n.endsWith('.mp4'));
    expect(Object.keys(embedded).sort()).toEqual(stored.sort());
    for (const path of stored) expect(embedded[path]).toEqual(files[path]);
  });

  it('rejects an invalid runtime key or value with a typed PackInputError naming the key', () => {
    const bad = ['', '/abs.js', '../x.js', 'a/../b.js', 'a//b.js', './a.js', 'https:x.js', 'a\\b.js', 'dir/', 'a\u0000b.js'];
    for (const key of bad) {
      const r = buildPack(f1Input({ runtimeBundle: { 'ok.js': Uint8Array.of(1), [key]: Uint8Array.of(2) } }));
      expect(isTypedError(r), `key ${JSON.stringify(key)}`).toBe(true);
      const err = r as PackInputError;
      expect(err.kind).toBe('PackInputError');
      expect(err.field).toBe('runtimeBundle');
      expect(err.key).toBe(key);
    }
    const notBytes = buildPack(f1Input({ runtimeBundle: { 'a.js': [1, 2] as unknown as Uint8Array } }));
    expect(notBytes).toMatchObject({ kind: 'PackInputError', field: 'runtimeBundle', key: 'a.js' });
  });
});

describe('buildPack: determinism', () => {
  it('produces byte-identical ZIPs for equal inputs, with and without a bundle', () => {
    expect(build(f1Input())).toEqual(build(f1Input()));
    expect(build(f1Input({ runtimeBundle: STUB_RUNTIME }))).toEqual(
      build(f1Input({ runtimeBundle: { ...STUB_RUNTIME } })),
    );
  });

  it('does not depend on runtimeBundle key insertion order (every permutation)', () => {
    const keys = Object.keys(STUB_RUNTIME);
    const permutations = (xs: string[]): string[][] =>
      xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
    const reference = build(f1Input({ runtimeBundle: STUB_RUNTIME }));
    for (const order of permutations(keys)) {
      const bundle: Record<string, Uint8Array> = {};
      for (const k of order) bundle[k] = STUB_RUNTIME[k]!;
      expect(build(f1Input({ runtimeBundle: bundle }))).toEqual(reference);
    }
  });

  describe('time zone independence', () => {
    const original = process.env['TZ'];
    afterEach(() => {
      if (original === undefined) delete process.env['TZ'];
      else process.env['TZ'] = original;
    });

    it('gives identical bytes and a fixed DOS time of 1980-01-01 00:00:00 under different TZ settings', () => {
      const zones = [
        'UTC',
        'Pacific/Auckland',
        'America/Los_Angeles',
        'Asia/Kolkata',
        'Pacific/Chatham',
        'Pacific/Kiritimati',
        'America/St_Johns',
        'Pacific/Pago_Pago',
      ];
      const offsets = new Set<number>();
      const zips: Uint8Array[] = [];
      for (const tz of zones) {
        process.env['TZ'] = tz;
        // Proves the TZ change took effect in this process: the zone's offset is observable.
        offsets.add(new Date(2020, 6, 1, 12).getTimezoneOffset());
        zips.push(build(f1Input({ runtimeBundle: STUB_RUNTIME })));
      }
      expect(offsets.size).toBeGreaterThan(4);
      for (const zip of zips) expect(zip).toEqual(zips[0]);
      for (const entry of centralDirectory(zips[0]!)) {
        expect(entry.time, entry.name).toBe(0); // 00:00:00
        expect(entry.date, entry.name).toBe((0 << 9) | (1 << 5) | 1); // 1980-01-01
      }
    });
  });
});

describe('buildPack: input validation', () => {
  it('rejects a broken output that was not built from the supplied recipe', () => {
    const other = graft(buildF2CounterExampleRecipe(1));
    const r = buildPack(f1Input({ broken: other }));
    expect(r).toMatchObject({ kind: 'PackInputError', field: 'broken' });
  });

  it('rejects a Sender_Expectation that is not plain JSON data', () => {
    const bad = { ...SENDER, senderObservations: [{ evidenceLayer: 'player', record: () => 1 }] } as unknown as SenderExpectation;
    expect(buildPack(f1Input({ senderExpectation: bad }))).toMatchObject({
      kind: 'PackInputError',
      field: 'senderExpectation',
    });
  });

  it('rejects a segment file name outside the s<N>.m4s pattern', () => {
    const input = f1Input();
    const broken = { ...input.broken, segmentFileNames: input.broken.segmentFileNames.map((n, i) => (i === 0 ? '../s1.m4s' : n)) };
    expect(buildPack({ ...input, broken })).toMatchObject({ kind: 'PackInputError', field: 'broken', key: '../s1.m4s' });
  });
});

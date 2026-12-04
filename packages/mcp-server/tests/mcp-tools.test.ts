/**
 * Requirement traceability suite for the recipient MCP server (Requirement 23.1 - 23.7, task 19.3).
 *
 * Every test here goes through the real MCP protocol layer (`createServer()` + the SDK's linked in-memory
 * transport pair + `Client`, so `tools/list`, `tools/call` and `isError` results are exercised), plus one
 * test that spawns the built `dist/index.js` over real stdio. `tools.test.ts` covers the tool functions
 * directly; this file adds the protocol-level and requirement-level checks it lacks.
 */
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCandidatePatch,
  buildF1Recipe,
  buildF2Recipe,
  buildF2CounterExampleRecipe,
  buildF3Recipe,
  buildPack,
  canonicalRecipeJson,
  encodeRecipe,
  graftGhostStream,
  isParseError,
  readChildBoxes,
  sha256Hex,
  verifyProvenance,
} from '@ghost-stream/core';
import type { GhostStreamOutput, TimelineRecipe } from '@ghost-stream/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadDonor } from '../src/donors.js';
import { createServer } from '../src/index.js';
import { MAX_INPUT_FILE_BYTES, MAX_RESPONSE_BYTES, utf8Length } from '../src/limits.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(HERE, '..');
const DIST_ENTRY = join(PACKAGE_DIR, 'dist', 'index.js');

const SENTINEL = 'SENTINEL-PRIVATE-BYTES-7f3a91';
const PRIVATE_ENTRY = 'customer-board-final.mp4';
const F1_HASH = 'p1.f1-tfdt-jump.1.0.0';

const tmp = mkdtempSync(join(tmpdir(), 'ghost-stream-mcp-trace-'));
const work = join(tmp, 'work');
mkdirSync(work);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makePack(recipe: TimelineRecipe, entryTransform?: (files: Record<string, Uint8Array>) => void): Uint8Array {
  const donor = loadDonor(recipe.donorId);
  if (!donor.ok) throw new Error('donor');
  const broken = graftGhostStream(recipe, donor.value) as GhostStreamOutput;
  if ('kind' in broken) throw new Error('graft');
  const patched = applyCandidatePatch(broken, recipe.faultExperiment);
  if ('kind' in patched) throw new Error('patch');
  const report = verifyProvenance(broken, recipe, donor.value);
  const pack = buildPack({
    recipe,
    broken,
    patched: patched.output,
    report,
    senderExpectation: {
      schemaVersion: 1,
      structuralPredictions: [{ faultExperiment: recipe.faultExperiment as 'F1', prediction: 'structural prediction text' }],
      senderObservations: [],
    },
  });
  if ('kind' in pack) throw new Error('pack');
  if (entryTransform === undefined) return pack;
  const files = { ...unzipSync(pack) };
  entryTransform(files);
  return zipSync(files);
}

function writeFile(name: string, bytes: Uint8Array | string): string {
  const path = join(tmp, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

const F3_NEGATIVE = (): TimelineRecipe => buildF3Recipe({ num: -1n, den: 2n }, { num: 0n, den: 1n });

/** A pack whose playlist and init are valid but which carries one extra entry. */
const packWithExtraEntry = (name: string): Uint8Array =>
  makePack(buildF1Recipe(), (files) => {
    files[name] = strToU8(SENTINEL);
  });

// ---------------------------------------------------------------------------
// Protocol helpers
// ---------------------------------------------------------------------------

interface Called {
  /** The `isError` flag of the MCP result. */
  readonly isError: boolean;
  /** The single text content item, exactly as sent. */
  readonly text: string;
  readonly bytes: number;
  /** The whole MCP result, serialized. Used for "never echoes" assertions. */
  readonly serialized: string;
  readonly body: any;
}

let client: Client;
let closeClient: () => Promise<void>;

beforeAll(async () => {
  const server = createServer({ cwd: work });
  client = new Client({ name: 'traceability', version: '0.0.0' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  closeClient = async () => {
    await client.close();
    await server.close();
  };
});
afterAll(async () => {
  await closeClient();
});

async function call(name: string, args: Record<string, unknown>): Promise<Called> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content).toHaveLength(1);
  expect(content[0]!.type).toBe('text');
  const text = content[0]!.text;
  return {
    isError: result.isError === true,
    text,
    bytes: utf8Length(text),
    serialized: JSON.stringify(result),
    body: JSON.parse(text),
  };
}

const inspect = (args: Record<string, unknown>) => call('inspect_public_recipe', args);
const graft = (args: Record<string, unknown>) => call('graft_from_recipe', args);
const verify = (args: Record<string, unknown>) => call('verify_sanitization', args);

let stderrChunks: string[] = [];
beforeEach(() => {
  stderrChunks = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    return true;
  }) as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
});
const stderrText = (): string => stderrChunks.join('');

/** Strings that must not appear in any response: absolute paths, the temp dir, stack traces. */
function expectNoLeaks(text: string, extra: readonly string[] = []): void {
  for (const dir of new Set([tmp, realpathSync(tmp), tmpdir(), realpathSync(tmpdir())])) {
    expect(text, `contains ${dir}`).not.toContain(dir);
  }
  expect(text).not.toContain('ghost-stream-mcp-trace-');
  expect(text).not.toMatch(/(?:^|[\s"'(=:])\/(?:Users|home|var|private|tmp|etc|root|opt|usr)\//);
  expect(text).not.toMatch(/[A-Za-z]:\\\\/);
  expect(text).not.toContain('file://');
  expect(text).not.toContain('node_modules');
  expect(text).not.toMatch(/\\n\s+at\s/);
  expect(text).not.toMatch(/\bat \S+ \(.*:\d+:\d+\)/);
  for (const needle of extra) expect(text, `contains ${needle}`).not.toContain(needle);
}

function expectTypedError(r: Called, kind: string): void {
  expect(r.isError).toBe(true);
  expect(r.body.ok).toBe(false);
  expect(r.body.error.kind).toBe(kind);
  expect(typeof r.body.error.message).toBe('string');
  expectNoLeaks(r.serialized);
  expectNoLeaks(stderrText());
}

// ---------------------------------------------------------------------------
// 23.1: stdio server exposing exactly three tools
// ---------------------------------------------------------------------------

describe('Requirement 23.1: exactly three read-only tools', () => {
  it('lists exactly [inspect_public_recipe, graft_from_recipe, verify_sanitization]', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['inspect_public_recipe', 'graft_from_recipe', 'verify_sanitization']);
  });

  it('marks every tool read-only, idempotent, closed-world and non-destructive', async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.annotations, t.name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(typeof t.description).toBe('string');
      expect(t.description!.length).toBeGreaterThan(20);
    }
  });

  it('publishes a closed JSON-Schema object per tool with the documented properties', async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const schema = (name: string) => byName.get(name)!.inputSchema as any;

    expect(schema('inspect_public_recipe')).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(schema('inspect_public_recipe').properties).sort()).toEqual(['hash', 'path', 'recipe_json']);

    expect(schema('graft_from_recipe')).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(schema('graft_from_recipe').properties).sort()).toEqual([
      'donor_id',
      'hash',
      'include_playlist',
      'path',
      'recipe_json',
    ]);
    expect(schema('graft_from_recipe').properties.include_playlist.type).toBe('boolean');

    expect(schema('verify_sanitization')).toMatchObject({ type: 'object', additionalProperties: false, required: ['pack_path'] });
    expect(Object.keys(schema('verify_sanitization').properties)).toEqual(['pack_path']);

    for (const name of byName.keys()) {
      for (const prop of Object.values<any>(schema(name).properties)) {
        expect(['string', 'boolean']).toContain(prop.type);
        expect(typeof prop.description).toBe('string');
      }
    }
  });

  it('answers an unknown tool name with a typed isError result and no echo of the name', async () => {
    const r = await call('delete_everything_secret', {});
    expectTypedError(r, 'UnknownToolError');
    expect(r.serialized).not.toContain('delete_everything_secret');
  });

  it('rejects unexpected arguments with a typed error that does not echo them', async () => {
    const r = await inspect({ hash: F1_HASH, 'customer-secret-key.mp4': 'x' });
    expectTypedError(r, 'InvalidArgumentError');
    expect(r.serialized).not.toContain('customer-secret');
  });
});

// ---------------------------------------------------------------------------
// 23.2: inspect_public_recipe
// ---------------------------------------------------------------------------

describe('Requirement 23.2: inspect_public_recipe success shapes', () => {
  const expectRecipeShape = (body: any, fault: string): void => {
    expect(body.tool).toBe('inspect_public_recipe');
    expect(body.faultExperiment).toBe(fault);
    expect(body.recipe.faultExperiment).toBe(fault);
    expect(Object.keys(body.recipe).sort()).toEqual(
      ['baseShift', 'donorId', 'faultExperiment', 'recipeVersion', 'schemaVersion', 'segments', 'tracks', ...(body.recipe.f3 ? ['f3'] : [])].sort(),
    );
    expect(body.publicTimingDisclosure.items.length).toBeGreaterThan(0);
    for (const item of body.publicTimingDisclosure.items) expect(Object.keys(item).sort()).toEqual(['field', 'value']);
    expect(body.counts).toEqual({
      tracks: body.recipe.tracks.length,
      segments: body.recipe.segments.length,
      disclosureItems: body.publicTimingDisclosure.items.length,
    });
    for (const s of body.recipe.segments) {
      expect(Object.keys(s).sort()).toEqual(['discontinuity', 'extinf', 'gap', 'sampleDurationTotal']);
      expect(typeof s.sampleDurationTotal).toBe('string');
    }
  };

  it('hash input: preset short code (with and without "#") and self-contained r1 hash', async () => {
    const plain = await inspect({ hash: F1_HASH });
    const hashed = await inspect({ hash: `#${F1_HASH}` });
    expect(plain.isError).toBe(false);
    expect(plain.body.source).toBe('hash');
    expectRecipeShape(plain.body, 'F1');
    expect(hashed.body).toEqual(plain.body);
    expect(plain.body.recipe.segments.map((s: any) => s.discontinuity)).toEqual([false, false, false, false]);
    expect(plain.body.recipe.tracks[0].tickBoundaries).toEqual(['0', '3250', '5250', '7250']);
    expect(plain.body.pack).toBeUndefined();

    const encoded = encodeRecipe(F3_NEGATIVE());
    if (!('kind' in encoded) || encoded.kind !== 'self-contained') throw new Error('expected an r1 hash');
    const selfContained = await inspect({ hash: encoded.hash });
    expect(selfContained.body.faultExperiment).toBe('F3');
    expect(selfContained.body.recipe.baseShift).toBe('1/2');
  });

  it('recipe JSON input: same recipe as the hash form', async () => {
    const viaJson = await inspect({ recipe_json: canonicalRecipeJson(buildF1Recipe()) });
    const viaHash = await inspect({ hash: F1_HASH });
    expect(viaJson.isError).toBe(false);
    expect(viaJson.body.source).toBe('recipe-json');
    expect(viaJson.body.recipe).toEqual(viaHash.body.recipe);
    expect(viaJson.body.publicTimingDisclosure).toEqual(viaHash.body.publicTimingDisclosure);
  });

  it('.json file input: same recipe, reported as a recipe-file', async () => {
    const path = writeFile('inspect/recipe.json', canonicalRecipeJson(buildF1Recipe()));
    const r = await inspect({ path });
    expect(r.isError).toBe(false);
    expect(r.body.source).toBe('recipe-file');
    expectRecipeShape(r.body, 'F1');
    expectNoLeaks(r.serialized);
  });

  it('.zip pack input: recipe, disclosure and a pack summary of fixed paths, sizes and hashes', async () => {
    const path = writeFile('inspect/f1.zip', makePack(buildF1Recipe()));
    const r = await inspect({ path });
    expect(r.isError).toBe(false);
    expect(r.body.source).toBe('pack');
    expectRecipeShape(r.body, 'F1');
    expect(r.body.pack.fileCount).toBe(r.body.pack.files.length);
    expect(r.body.pack.segmentCounts).toEqual({ broken: 4, patched: 4 });
    for (const f of r.body.pack.files) {
      expect(f.path).not.toBe('(non-conforming value)');
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isInteger(f.bytes)).toBe(true);
    }
    expect(r.body.pack.senderExpectation).toEqual({ structuralPredictionCount: 1, faultExperiments: ['F1'], observationCount: 0 });
    expect(r.serialized).not.toContain('structural prediction text');
    expectNoLeaks(r.serialized);
  });

  it('F3 negative-offset pack: the joint baseShift and f3 offset appear as exact rationals', async () => {
    const path = writeFile('inspect/f3.zip', makePack(F3_NEGATIVE()));
    const r = await inspect({ path });
    expect(r.isError).toBe(false);
    expectRecipeShape(r.body, 'F3');
    expect(r.body.recipe.baseShift).toBe('1/2');
    expect(r.body.recipe.f3).toEqual({ offset: '-1/2', drift: '0/1' });
    expect(r.body.recipe.donorId).toBe('donor-av-beat');
    expect(r.body.recipe.tracks).toHaveLength(2);
    expect(r.body.publicTimingDisclosure.items.some((i: any) => /baseShift/i.test(i.field))).toBe(true);
  });

  it('F2 phantom-gap and missing-segment recipes differ only where the spec says', async () => {
    const phantom = await inspect({ recipe_json: canonicalRecipeJson(buildF2Recipe(1)) });
    const missing = await inspect({ recipe_json: canonicalRecipeJson(buildF2CounterExampleRecipe(1)) });
    expect(phantom.body.faultExperiment).toBe('F2');
    expect(phantom.body.recipe.segments.map((s: any) => s.gap)).toEqual([false, true, false, false]);
    expect(missing.body.recipe.segments.map((s: any) => s.gap)).toEqual([false, false, false, false]);
  });

  it('echoes a free-text donorId only when it looks like an identifier', async () => {
    const recipe = JSON.parse(canonicalRecipeJson(buildF1Recipe()));
    recipe.donorId = '/Users/secret/board final.mp4';
    const r = await inspect({ recipe_json: JSON.stringify(recipe) });
    if (!r.isError) {
      expect(r.body.recipe.donorId).toBe('(non-conforming value)');
    }
    expect(r.serialized).not.toContain('/Users/secret');
    expect(r.serialized).not.toContain('board final');
  });
});

// ---------------------------------------------------------------------------
// 23.3: graft_from_recipe
// ---------------------------------------------------------------------------

describe('Requirement 23.3: graft_from_recipe success shapes', () => {
  const SHA = /^[0-9a-f]{64}$/;

  function expectGraftShape(body: any, fault: string): void {
    expect(body.tool).toBe('graft_from_recipe');
    expect(body.faultExperiment).toBe(fault);
    expect(body.files[0]).toMatchObject({ path: 'index.m3u8', role: 'playlist' });
    expect(body.files[1]).toMatchObject({ path: 'init.mp4', role: 'init' });
    for (const f of body.files) {
      if (f.omitted === true) {
        expect(f).toEqual({ path: f.path, role: 'segment', omitted: true });
        continue;
      }
      expect(Number.isInteger(f.bytes) && f.bytes > 0).toBe(true);
      expect(f.sha256).toMatch(SHA);
      // No byte arrays or base64 payloads in file entries.
      expect(Object.keys(f).every((k) => ['path', 'role', 'bytes', 'sha256', 'mdatSha256', 'expectedMdatSha256', 'mdatMatchesDonorManifest'].includes(k))).toBe(true);
    }
    const present = body.files.filter((f: any) => f.omitted !== true);
    expect(body.counts.fileCount).toBe(present.length);
    expect(body.counts.totalBytes).toBe(present.reduce((n: number, f: any) => n + f.bytes, 0));
    expect(body.counts.segmentCount).toBe(body.files.filter((f: any) => f.role === 'segment').length);
  }

  it('hash input (F1): file list with sizes and SHA-256, mdat equal to the donor manifest', async () => {
    const r = await graft({ hash: F1_HASH });
    expect(r.isError).toBe(false);
    expectGraftShape(r.body, 'F1');
    expect(r.body.source).toBe('hash');
    expect(r.body.donorId).toBe('donor-video-2s');
    expect(r.body.counts).toMatchObject({ fileCount: 6, segmentCount: 4, omittedSegmentCount: 0 });
    expect(r.body.allMdatMatchDonorManifest).toBe(true);
    for (const f of r.body.files.filter((x: any) => x.role === 'segment')) {
      expect(f.mdatSha256).toMatch(SHA);
      expect(f.mdatSha256).toBe(f.expectedMdatSha256);
      expect(f.mdatMatchesDonorManifest).toBe(true);
    }
    expect(r.body.baseShift).toEqual({ seconds: '0/1', perTrackTicks: expect.any(Object) });
    expect(r.body.playlistText).toBeUndefined();
  });

  it('hash, recipe JSON and .json file inputs give the same file list', async () => {
    const byHash = await graft({ hash: F1_HASH });
    const byJson = await graft({ recipe_json: canonicalRecipeJson(buildF1Recipe()) });
    const byFile = await graft({ path: writeFile('graft/r.json', canonicalRecipeJson(buildF1Recipe())) });
    expect(byJson.body.source).toBe('recipe-json');
    expect(byFile.body.source).toBe('recipe-file');
    for (const r of [byJson, byFile]) {
      expect(r.body.files).toEqual(byHash.body.files);
      expect(r.body.counts).toEqual(byHash.body.counts);
    }
  });

  it('.zip pack input: a grafted file list that matches the pack recipe', async () => {
    const r = await graft({ path: writeFile('graft/f1.zip', makePack(buildF1Recipe())) });
    expect(r.isError).toBe(false);
    expect(r.body.source).toBe('pack');
    expectGraftShape(r.body, 'F1');
    expect(r.body.files).toEqual((await graft({ hash: F1_HASH })).body.files);
  });

  it('include_playlist adds only the regenerated playlist text', async () => {
    const r = await graft({ hash: F1_HASH, include_playlist: true, donor_id: 'donor-video-2s' });
    expect(r.body.playlistText).toContain('#EXTM3U');
    expect(r.body.playlistText).not.toContain('http');
    expectNoLeaks(r.serialized);
  });

  it('F3 negative-offset pack: baseShift and per-track ticks appear in the result', async () => {
    const r = await graft({ path: writeFile('graft/f3.zip', makePack(F3_NEGATIVE())) });
    expect(r.isError).toBe(false);
    expectGraftShape(r.body, 'F3');
    expect(r.body.donorId).toBe('donor-av-beat');
    // 1/2 s at 90000 Hz video and 48000 Hz audio, one joint shift for both tracks.
    expect(r.body.baseShift.seconds).toBe('1/2');
    expect(Object.values(r.body.baseShift.perTrackTicks).sort()).toEqual(['24000', '45000']);
    expect(r.body.allMdatMatchDonorManifest).toBe(true);
  });

  it('F2 missing-segment recipe: the omitted segment is flagged and carries no hash or size', async () => {
    const recipeJson = canonicalRecipeJson(buildF2CounterExampleRecipe(1));
    const r = await graft({ recipe_json: recipeJson });
    expect(r.isError).toBe(false);
    expectGraftShape(r.body, 'F2');
    const omitted = r.body.files.filter((f: any) => f.omitted === true);
    expect(omitted).toHaveLength(1);
    expect(omitted[0]).toEqual({ path: 's2.m4s', role: 'segment', omitted: true });
    expect(r.body.counts).toMatchObject({ fileCount: 5, segmentCount: 4, omittedSegmentCount: 1 });
    expect(r.body.allMdatMatchDonorManifest).toBe(true);
    // The phantom-gap variant keeps the file on disk.
    const phantom = await graft({ recipe_json: canonicalRecipeJson(buildF2Recipe(1)) });
    expect(phantom.body.counts.omittedSegmentCount).toBe(0);
  });

  it('is deterministic: the same call twice returns byte-identical text', async () => {
    const a = await graft({ hash: F1_HASH, include_playlist: true });
    const b = await graft({ hash: F1_HASH, include_playlist: true });
    expect(b.text).toBe(a.text);
  });

  it('rejects a donor_id that differs from the recipe donor, including the confidential sample', async () => {
    expectTypedError(await graft({ hash: F1_HASH, donor_id: 'donor-av-beat' }), 'DonorMismatchError');
    const sample = await graft({ hash: F1_HASH, donor_id: 'sample-confidential-board' });
    expectTypedError(sample, 'DonorMismatchError');
    expect(sample.body.error.donorId).toBe('sample-confidential-board');
    expectTypedError(await graft({ hash: F1_HASH, donor_id: '../../etc/passwd' }), 'UnknownDonorError');
  });

  it('rejects a recipe that names the confidential sample donor or an unknown donor', async () => {
    for (const donorId of ['sample-confidential-board', 'no-such-donor']) {
      const recipe = JSON.parse(canonicalRecipeJson(buildF1Recipe()));
      recipe.donorId = donorId;
      const r = await graft({ recipe_json: JSON.stringify(recipe) });
      expectTypedError(r, 'UnknownDonorError');
      expect(r.body.error.donorId).toBe(donorId);
    }
  });

  it('rejects an F3 recipe grafted onto the video-only donor', async () => {
    const recipe = JSON.parse(canonicalRecipeJson(F3_NEGATIVE()));
    recipe.donorId = 'donor-video-2s';
    const r = await graft({ recipe_json: JSON.stringify(recipe) });
    expect(r.isError).toBe(true);
    expect(r.body.error.kind).toMatch(/^(GraftFailedError|InvalidRecipeError)$/);
    expectNoLeaks(r.serialized);
  });
});

// ---------------------------------------------------------------------------
// 23.4: verify_sanitization
// ---------------------------------------------------------------------------

describe('Requirement 23.4: verify_sanitization returns the Media Provenance Report', () => {
  it('F1 pack: report fields, counts, and the not-a-cryptographic-proof statement', async () => {
    const r = await verify({ pack_path: writeFile('verify/f1.zip', makePack(buildF1Recipe())) });
    expect(r.isError).toBe(false);
    expect(r.body).toMatchObject({
      tool: 'verify_sanitization',
      title: 'Media Provenance Report',
      overall: 'pass',
      faultExperiment: 'F1',
      donorId: 'donor-video-2s',
      patchedSide: 'verified',
      embeddedReportOverall: 'pass',
    });
    for (const side of ['broken', 'patched'] as const) {
      const report = r.body.reports[side];
      expect(report.title).toBe('Media Provenance Report');
      expect(report.overall).toBe('pass');
      expect(report.checkCount).toBe(report.checks.length);
      expect(report.failedCount).toBe(0);
      expect(report.failures).toEqual([]);
      expect(report.checks.every((c: any) => c.pass === true)).toBe(true);
      expect(report.checks.some((c: any) => c.check === 'mdat-sha256')).toBe(true);
      expect(report.publicTimingDisclosure.items.length).toBeGreaterThan(0);
    }
    expect(r.body.statement).toContain('Media Provenance Report');
    expect(r.body.statement).toContain('not a cryptographic proof against timing side channels');
    expect(r.body.reports.broken.statement).toBe(r.body.statement);
    expectNoLeaks(r.serialized);
  });

  it('F3 negative-offset pack: the joint baseShift is reported for both tracks', async () => {
    const r = await verify({ pack_path: writeFile('verify/f3.zip', makePack(F3_NEGATIVE())) });
    expect(r.isError).toBe(false);
    expect(r.body.faultExperiment).toBe('F3');
    expect(r.body.overall).toBe('pass');
    expect(r.body.reports.broken.baseShift.seconds).toBe('1/2');
    expect(Object.values(r.body.reports.broken.baseShift.perTrackTicks).sort()).toEqual(['24000', '45000']);
    expect(r.body.statement).toContain('not a cryptographic proof');
  });

  it('is deterministic: the same pack twice returns byte-identical text', async () => {
    const path = writeFile('verify/det.zip', makePack(buildF1Recipe()));
    expect((await verify({ pack_path: path })).text).toBe((await verify({ pack_path: path })).text);
  });

  it('requires pack_path and rejects a .json path', async () => {
    expectTypedError(await verify({}), 'InvalidArgumentError');
    expectTypedError(await verify({ pack_path: writeFile('verify/r.json', '{}') }), 'UnsupportedPathError');
  });

  it('typed rejection for a pack whose segment bytes were tampered (manifest hash mismatch)', async () => {
    const path = writeFile(
      'verify/tampered.zip',
      makePack(buildF1Recipe(), (files) => {
        const seg = new Uint8Array(files['broken/s1.m4s']!);
        seg[seg.length - 1] = seg[seg.length - 1]! ^ 0xff;
        files['broken/s1.m4s'] = seg;
      }),
    );
    for (const r of [await verify({ pack_path: path }), await inspect({ path })]) {
      expectTypedError(r, 'PackRejectedError');
      expect(r.body.error.reason).toBe('integrity-check-failed');
      // Only a fixed, allowlisted pack path is ever named.
      expect(r.body.error.entry).toBe('broken/s1.m4s');
    }
  });

  it('a tampered mdat whose manifest was also rewritten is never reported as a pass', async () => {
    const path = writeFile(
      'verify/tampered-consistent.zip',
      makePack(buildF1Recipe(), (files) => {
        const seg = new Uint8Array(files['broken/s1.m4s']!);
        seg[seg.length - 1] = seg[seg.length - 1]! ^ 0xff;
        files['broken/s1.m4s'] = seg;
        const view = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
        const boxes = readChildBoxes(view, 0, seg.length, 1);
        if (isParseError(boxes)) throw new Error('parse');
        const mdat = boxes.find((b) => b.type === 'mdat')!;
        const manifest = JSON.parse(new TextDecoder().decode(files['pack-manifest.json']));
        const entry = manifest.files.find((f: any) => f.path === 'broken/s1.m4s');
        entry.sha256 = sha256Hex(seg);
        entry.mdatSha256 = sha256Hex(seg.subarray(mdat.payloadStart, mdat.end));
        files['pack-manifest.json'] = strToU8(JSON.stringify(manifest));
      }),
    );
    const r = await verify({ pack_path: path });
    expectNoLeaks(r.serialized);
    if (r.isError) {
      expect(r.body.error.kind).toBe('PackRejectedError');
    } else {
      expect(r.body.overall).toBe('fail');
      expect(r.body.reports.broken.overall).toBe('fail');
      expect(r.body.reports.broken.failedCount).toBeGreaterThan(0);
      expect(r.body.reports.broken.failures.some((f: any) => f.check === 'mdat-sha256')).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 23.5: path and allowlist rejection
// ---------------------------------------------------------------------------

describe('Requirement 23.5: rejected inputs return typed errors without echoing', () => {
  const PATH_TOOLS: Array<[string, (p: string) => Promise<Called>]> = [
    ['inspect_public_recipe', (p) => inspect({ path: p })],
    ['graft_from_recipe', (p) => graft({ path: p })],
    ['verify_sanitization', (p) => verify({ pack_path: p })],
  ];

  describe.each(PATH_TOOLS)('%s', (_name, run) => {
    it.each([
      ['an .mp4 file', 'customer-movie.mp4'],
      ['an .m3u8 playlist', 'customer-index.m3u8'],
      ['a path with no extension', 'customer-board'],
      ['a double extension', 'customer-board.zip.txt'],
      ['a hidden file named .zip', 'dir/.hidden'],
    ])('rejects %s before touching the disk', async (_label, p) => {
      const r = await run(p);
      expectTypedError(r, 'UnsupportedPathError');
      expect(r.serialized).not.toContain('customer');
      expect(r.serialized).not.toContain(p);
    });

    it.each([
      ['an absolute path', '/etc/hosts'],
      ['a ".." traversal to a system file', '../../../../../../../../etc/passwd'],
      ['a ".." traversal to a media file', '../outside-media.mp4'],
      ['a "sub/.." traversal ending in .m3u8', 'sub/../../outside-playlist.m3u8'],
    ])('rejects %s', async (_label, p) => {
      writeFile('outside-media.mp4', 'x');
      const r = await run(p);
      expectTypedError(r, 'UnsupportedPathError');
      expect(r.serialized).not.toContain('..');
      expect(r.serialized).not.toContain('outside');
    });

    it('reports a missing .zip reached through ".." as not-found without echoing the path', async () => {
      const r = await run('../no-such-dir/../missing-customer-pack.zip');
      expectTypedError(r, 'InputFileError');
      expect(r.body.error.reason).toBe('not-found');
      expect(r.serialized).not.toContain('missing-customer-pack');
    });

    it('rejects a directory named like an allowed file', async () => {
      const dir = join(tmp, `dir-${_name}.zip`);
      mkdirSync(dir);
      const r = await run(dir);
      expectTypedError(r, 'InputFileError');
      expect(r.body.error.reason).toBe('not-a-file');
    });

    it('rejects a symlink named .zip whose target is another file type', async () => {
      const target = writeFile(`link-target-${_name}.txt`, SENTINEL);
      const link = join(tmp, `link-${_name}.zip`);
      symlinkSync(target, link);
      const r = await run(link);
      expectTypedError(r, 'UnsupportedPathError');
      expect(r.serialized).not.toContain(SENTINEL);
      expect(r.serialized).not.toContain('link-target');
    });

    it('rejects a file above the input size limit', async () => {
      const big = join(tmp, `big-${_name}.zip`);
      const fd = openSync(big, 'w');
      ftruncateSync(fd, MAX_INPUT_FILE_BYTES + 1);
      closeSync(fd);
      expect(statSync(big).size).toBe(MAX_INPUT_FILE_BYTES + 1);
      const r = await run(big);
      expectTypedError(r, 'InputFileError');
      expect(r.body.error.reason).toBe('too-large');
      rmSync(big);
    });
  });

  it('inspect and graft also reject a symlink named .json that points at a non-allowed target', async () => {
    const target = writeFile('json-link-target.txt', SENTINEL);
    const link = join(tmp, 'json-link.json');
    symlinkSync(target, link);
    expectTypedError(await inspect({ path: link }), 'UnsupportedPathError');
    expectTypedError(await graft({ path: link }), 'UnsupportedPathError');
  });

  it('verify_sanitization rejects a .zip symlink that points at a .json file', async () => {
    const target = writeFile('zip-to-json-target.json', canonicalRecipeJson(buildF1Recipe()));
    const link = join(tmp, 'zip-to-json.zip');
    symlinkSync(target, link);
    expectTypedError(await verify({ pack_path: link }), 'UnsupportedPathError');
  });

  it('an oversize .json recipe file is rejected without echoing content', async () => {
    const path = writeFile('inspect/huge.json', `{"x":"${'a'.repeat(1024 * 1024 + 10)}"}`);
    const r = await inspect({ path });
    expectTypedError(r, 'InputFileError');
    expect(r.body.error.reason).toBe('too-large');
  });

  describe.each([
    ['a top-level media file', PRIVATE_ENTRY],
    ['a media file inside broken/', `broken/${PRIVATE_ENTRY}`],
    ['a segment-like name outside the pattern', 'broken/customer-board-s1.m4s'],
    ['a private metadata file', 'udta-private-notes.bin'],
    ['a traversal entry', '../customer-board-final.mp4'],
  ])('a pack with %s', (_label, entry) => {
    const stem = 'customer-board';

    it.each([
      ['inspect_public_recipe', (p: string) => inspect({ path: p })],
      ['graft_from_recipe', (p: string) => graft({ path: p })],
      ['verify_sanitization', (p: string) => verify({ pack_path: p })],
    ] as Array<[string, (p: string) => Promise<Called>]>)('is rejected by %s without echoing the entry or its content', async (_name, run) => {
      const path = writeFile(`allowlist/${_name}.zip`, packWithExtraEntry(entry));
      const r = await run(path);
      expectTypedError(r, 'PackRejectedError');
      expect(r.body.error.reason).toBe('entry-outside-allowlist');
      expect(r.body.error.entry).toBeUndefined();
      expect(r.body.ok).toBe(false);
      for (const text of [r.serialized, stderrText()]) {
        expect(text).not.toContain(entry);
        expect(text).not.toContain(PRIVATE_ENTRY);
        expect(text).not.toContain(stem);
        expect(text).not.toContain('udta-private');
        expect(text).not.toContain(SENTINEL);
        expect(text).not.toContain(Buffer.from(SENTINEL).toString('base64'));
      }
    });
  });

  it('a pack that is not a ZIP is rejected with a category only', async () => {
    const r = await verify({ pack_path: writeFile('allowlist/junk.zip', `${SENTINEL} is not a zip file, padding 0123456789`) });
    expectTypedError(r, 'PackRejectedError');
    expect(r.body.error.reason).toBe('archive-unreadable');
    expect(r.serialized).not.toContain(SENTINEL);
  });

  it('invalid recipe JSON does not echo unknown fields or values', async () => {
    const r = await inspect({ recipe_json: JSON.stringify({ [PRIVATE_ENTRY]: SENTINEL }) });
    expectTypedError(r, 'InvalidRecipeError');
    expect(r.serialized).not.toContain('customer-board');
    expect(r.serialized).not.toContain(SENTINEL);
    expectTypedError(await inspect({ recipe_json: `{ not json ${SENTINEL}` }), 'InvalidRecipeError');
  });

  it('a malformed hash returns a typed error that does not echo the hash', async () => {
    const r = await inspect({ hash: `p1.${SENTINEL}.9.9.9` });
    expectTypedError(r, 'InvalidHashError');
    expect(r.serialized).not.toContain(SENTINEL);
  });

});

// ---------------------------------------------------------------------------
// 23.6: only recipe fields, report fields, hashes and counts; 64 KiB cap
// ---------------------------------------------------------------------------

describe('Requirement 23.6: field allowlist and 64 KiB response cap', () => {
  /** An F1-shaped recipe with `n` segments: about 320 KB of JSON for n = 3000, within the 1 MiB input cap. */
  function hugeRecipeJson(n: number): string {
    const base = buildF1Recipe();
    const recipe: TimelineRecipe = {
      ...base,
      tracks: [{ ...base.tracks[0]!, tickBoundaries: Array.from({ length: n }, (_, i) => BigInt(i) * 180000n) }],
      segments: Array.from({ length: n }, () => ({ ...base.segments[0]! })),
    };
    return canonicalRecipeJson(recipe);
  }

  it('MAX_RESPONSE_BYTES is exactly 64 KiB', () => {
    expect(MAX_RESPONSE_BYTES).toBe(65536);
  });

  it('truncates an oversized recipe response to at most 64 KiB, marks it, and keeps the counts', async () => {
    const json = hugeRecipeJson(3000);
    expect(utf8Length(json)).toBeGreaterThan(MAX_RESPONSE_BYTES);
    expect(utf8Length(json)).toBeLessThan(1024 * 1024);

    const r = await inspect({ recipe_json: json });
    expect(r.isError).toBe(false);
    expect(r.bytes).toBeLessThanOrEqual(65536);
    expect(r.body.truncated).toBe(true);
    expect(r.body.truncation.limitBytes).toBe(65536);
    expect(r.body.truncation.omitted.length).toBeGreaterThan(0);
    for (const o of r.body.truncation.omitted) {
      expect(o.path).toMatch(/^(recipe|publicTimingDisclosure)\./);
      expect(o.unit).toBe('items');
      expect(o.count).toBeGreaterThan(0);
    }
    // The counts are computed before truncation and stay truthful.
    expect(r.body.tool).toBe('inspect_public_recipe');
    expect(r.body.faultExperiment).toBe('F1');
    expect(r.body.counts.segments).toBe(3000);
    expect(r.body.recipe.segments.length).toBeLessThan(3000);
    expectNoLeaks(r.serialized);
  });

  it('truncation is deterministic: the same call twice returns identical text', async () => {
    const json = hugeRecipeJson(3000);
    const a = await inspect({ recipe_json: json });
    const b = await inspect({ recipe_json: json });
    expect(a.body.truncated).toBe(true);
    expect(b.text).toBe(a.text);
  });

  it('truncation also holds through a .json file and the graft tool, which rejects the oversized recipe by type', async () => {
    const json = hugeRecipeJson(3000);
    const viaFile = await inspect({ path: writeFile('cap/huge.json', json) });
    expect(viaFile.bytes).toBeLessThanOrEqual(65536);
    expect(viaFile.body.truncated).toBe(true);
    // A 3000-segment recipe does not fit the 4-segment donor: a typed error, still under the cap.
    const grafted = await graft({ recipe_json: json });
    expect(grafted.isError).toBe(true);
    expect(grafted.bytes).toBeLessThanOrEqual(65536);
    expectNoLeaks(grafted.serialized);
  });

  it('a normal response is not truncated and carries no truncation fields', async () => {
    for (const r of [await inspect({ hash: F1_HASH }), await graft({ hash: F1_HASH, include_playlist: true })]) {
      expect(r.body.truncated).toBeUndefined();
      expect(r.body.truncation).toBeUndefined();
      expect(r.bytes).toBeLessThan(65536);
    }
  });

  it('every response, success or error, is within the cap and plain JSON text', async () => {
    const pack = writeFile('cap/pack.zip', makePack(buildF1Recipe()));
    const results = [
      await inspect({ hash: F1_HASH }),
      await inspect({ path: pack }),
      await graft({ path: pack, include_playlist: true }),
      await verify({ pack_path: pack }),
      await verify({ pack_path: 'x.mp4' }),
      await call('nope', {}),
    ];
    for (const r of results) {
      expect(r.bytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      expect(r.text.trim().startsWith('{')).toBe(true);
    }
  });

  it('returns only recipe fields, report fields, hashes and counts: no byte payloads in any success response', async () => {
    const pack = writeFile('cap/fields.zip', makePack(buildF1Recipe()));
    const results = [await inspect({ path: pack }), await graft({ path: pack, include_playlist: true }), await verify({ pack_path: pack })];
    for (const r of results) {
      // No raw MP4 box names, no base64 or hex payload runs, no launcher HTML.
      expect(r.text).not.toMatch(/\b(?:ftyp|moof|moov)\b/);
      expect(r.text).not.toMatch(/[A-Za-z0-9+/]{200,}={0,2}/);
      expect(r.text).not.toContain('<!DOCTYPE');
      expectNoLeaks(r.serialized);
    }
    // The verify result's per-check records name only fixed pack paths ("launcher.html#broken/init.mp4" style).
    const v = results[2]!;
    const files = new Set<string>(v.body.reports.broken.checks.map((c: any) => c.file));
    for (const f of files) expect(f).toMatch(/^[A-Za-z0-9._/#-]+$/);
    for (const f of files) expect(f).not.toContain('customer');
  });
});

// ---------------------------------------------------------------------------
// 23.7: imports
// ---------------------------------------------------------------------------

describe('Requirement 23.7: only @ghost-stream/core and @modelcontextprotocol/sdk (plus Node built-ins)', () => {
  it('every import specifier in src is a relative path, node:, core or the MCP SDK', () => {
    const dir = join(PACKAGE_DIR, 'src');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const specifier = /(?:^|\n)\s*(?:import|export)\b[^'"`;]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
    const seen = new Set<string>();
    for (const file of files) {
      const text = readFileSync(join(dir, file), 'utf8');
      for (const m of text.matchAll(specifier)) seen.add(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
    }
    expect(seen.size).toBeGreaterThan(0);
    for (const s of seen) {
      const allowed =
        s.startsWith('./') || s.startsWith('node:') || s === '@ghost-stream/core' || s.startsWith('@modelcontextprotocol/sdk/');
      expect(allowed, `unexpected import: ${s}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 23.1 over real stdio: the built dist/index.js
// ---------------------------------------------------------------------------

describe('Requirement 23.1: built server over real stdio', () => {
  const ci = process.env['CI'] !== undefined && process.env['CI'] !== '' && process.env['CI'] !== '0' && process.env['CI'] !== 'false';

  it('speaks only protocol frames on stdout and never leaks on stderr', async (ctx) => {
    if (!existsSync(DIST_ENTRY)) {
      const message =
        'packages/mcp-server/dist/index.js is missing. Run `pnpm --filter @ghost-stream/mcp-server build` before this test ' +
        '(the stdio test runs the built server).';
      if (ci) throw new Error(`CI mode: ${message}`);
      console.warn(`[mcp-tools.test] SKIPPED stdio test. ${message}`);
      ctx.skip();
      return;
    }

    const badPack = writeFile('stdio/bad.zip', packWithExtraEntry(PRIVATE_ENTRY));
    const goodPack = writeFile('stdio/good.zip', makePack(buildF1Recipe()));
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stdio-test', version: '0.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect_public_recipe', arguments: { hash: F1_HASH } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'verify_sanitization', arguments: { pack_path: 'movie.mp4' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'verify_sanitization', arguments: { pack_path: badPack } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'verify_sanitization', arguments: { pack_path: goodPack } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'graft_from_recipe', arguments: { hash: F1_HASH } } },
    ];
    const expectedIds = [1, 2, 3, 4, 5, 6, 7];

    const child = spawn(process.execPath, [DIST_ENTRY], { cwd: work, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    child.stderr.on('data', (d: string) => (stderr += d));

    const frames = (): any[] =>
      stdout
        .split('\n')
        .filter((l) => l.length > 0)
        .flatMap((l) => {
          try {
            return [JSON.parse(l)];
          } catch {
            return [];
          }
        });

    const exited = new Promise<void>((done) => child.once('close', () => done()));
    try {
      for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
      const deadline = Date.now() + 20000;
      while (!expectedIds.every((id) => frames().some((f) => f.id === id)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      child.stdin.end();
      child.kill('SIGTERM');
      await exited;
    }

    // stdout carries nothing but complete JSON-RPC 2.0 frames, one per line.
    const lines = stdout.split('\n');
    expect(lines[lines.length - 1]).toBe('');
    const nonEmpty = lines.filter((l) => l.length > 0);
    expect(nonEmpty.length).toBeGreaterThanOrEqual(expectedIds.length);
    for (const line of nonEmpty) {
      let frame: any;
      expect(() => (frame = JSON.parse(line)), `not JSON: ${line.slice(0, 80)}`).not.toThrow();
      expect(frame.jsonrpc).toBe('2.0');
      expect(frame.id !== undefined || typeof frame.method === 'string').toBe(true);
    }

    const byId = new Map<number, any>(frames().filter((f) => f.id !== undefined).map((f) => [f.id, f]));
    expect(byId.get(1).result.serverInfo.name).toBe('ghost-stream');
    expect(byId.get(1).result.capabilities.tools).toBeDefined();
    expect(byId.get(2).result.tools.map((t: any) => t.name)).toEqual(['inspect_public_recipe', 'graft_from_recipe', 'verify_sanitization']);

    const text = (id: number): string => byId.get(id).result.content[0].text;
    expect(byId.get(3).result.isError).toBeUndefined();
    expect(JSON.parse(text(3)).faultExperiment).toBe('F1');
    expect(byId.get(4).result.isError).toBe(true);
    expect(JSON.parse(text(4)).error.kind).toBe('UnsupportedPathError');
    expect(byId.get(5).result.isError).toBe(true);
    expect(JSON.parse(text(5)).error.reason).toBe('entry-outside-allowlist');
    expect(JSON.parse(text(6)).overall).toBe('pass');
    expect(JSON.parse(text(6)).title).toBe('Media Provenance Report');
    expect(JSON.parse(text(7)).allMdatMatchDonorManifest).toBe(true);

    for (const out of [stdout, stderr]) {
      expectNoLeaksIn(out);
      expect(out).not.toContain(PRIVATE_ENTRY);
      expect(out).not.toContain(SENTINEL);
    }
  }, 30000);

  /** Like {@link expectNoLeaks}, but the sandbox paths passed as arguments are not echoed in either stream. */
  function expectNoLeaksIn(text: string): void {
    expectNoLeaks(text);
    expect(text).not.toContain('stdio/bad.zip');
    expect(text).not.toContain('bad.zip');
    expect(text).not.toContain('good.zip');
  }
});

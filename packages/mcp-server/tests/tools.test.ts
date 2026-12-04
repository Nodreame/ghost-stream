import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyCandidatePatch,
  buildF1Recipe,
  buildPack,
  builtInPresets,
  canonicalRecipeJson,
  graftGhostStream,
  presetShortCode,
  verifyProvenance,
} from '@ghost-stream/core';
import type { GhostStreamOutput, TimelineRecipe } from '@ghost-stream/core';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { loadDonor } from '../src/donors.js';
import { createServer } from '../src/index.js';
import { MAX_RESPONSE_BYTES, capResponse, utf8Length } from '../src/limits.js';
import { graftFromRecipe, inspectPublicRecipe, verifySanitization } from '../src/tools.js';

const tmp = mkdtempSync(join(tmpdir(), 'ghost-stream-mcp-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function f1Pack(extraEntries: Record<string, Uint8Array> = {}): Uint8Array {
  const recipe: TimelineRecipe = buildF1Recipe();
  const donor = loadDonor(recipe.donorId);
  if (!donor.ok) throw new Error('donor');
  const broken = graftGhostStream(recipe, donor.value) as GhostStreamOutput;
  const patched = applyCandidatePatch(broken, 'F1');
  if ('kind' in patched) throw new Error('patch');
  const report = verifyProvenance(broken, recipe, donor.value);
  const pack = buildPack({
    recipe,
    broken,
    patched: patched.output,
    report,
    senderExpectation: {
      schemaVersion: 1,
      structuralPredictions: [{ faultExperiment: 'F1', prediction: 'CUSTOMER-SECRET-TEXT' }],
      senderObservations: [],
    },
  });
  if ('kind' in pack) throw new Error('pack');
  if (Object.keys(extraEntries).length === 0) return pack;
  return zipSync({ ...unzipSync(pack), ...extraEntries });
}

function write(name: string, bytes: Uint8Array | string): string {
  const path = join(tmp, name);
  writeFileSync(path, bytes);
  return path;
}

const parse = (r: ReturnType<typeof inspectPublicRecipe>): any => (r.ok ? r.data : r.error);

describe('inspect_public_recipe', () => {
  it('decodes a preset hash', () => {
    const r = inspectPublicRecipe({ hash: 'p1.f1-tfdt-jump.1.0.0' });
    expect(r.ok).toBe(true);
    const d = parse(r);
    expect(d.faultExperiment).toBe('F1');
    expect(d.recipe.tracks[0].tickBoundaries.every((t: unknown) => typeof t === 'string')).toBe(true);
    expect(d.publicTimingDisclosure.items.length).toBeGreaterThan(0);
  });

  it('reads inline JSON and a .json file to the same recipe', () => {
    const json = canonicalRecipeJson(buildF1Recipe());
    const inline = parse(inspectPublicRecipe({ recipe_json: json }));
    const file = parse(inspectPublicRecipe({ path: write('r.json', json) }));
    expect(file.recipe).toEqual(inline.recipe);
    expect(inline.source).toBe('recipe-json');
    expect(file.source).toBe('recipe-file');
  });

  it('reads a pack and returns only the allowlisted sender expectation summary', () => {
    const r = inspectPublicRecipe({ path: write('pack.zip', f1Pack()) });
    expect(r.ok).toBe(true);
    const d = parse(r);
    expect(d.pack.senderExpectation).toEqual({ structuralPredictionCount: 1, faultExperiments: ['F1'], observationCount: 0 });
    expect(JSON.stringify(d)).not.toContain('CUSTOMER-SECRET-TEXT');
  });

  it('requires exactly one source', () => {
    expect(parse(inspectPublicRecipe({}))).toMatchObject({ kind: 'InvalidArgumentError' });
    expect(parse(inspectPublicRecipe({ hash: 'p1.x', recipe_json: '{}' }))).toMatchObject({ kind: 'InvalidArgumentError' });
    expect(parse(inspectPublicRecipe({ hash: 'x', bogus: 1 }))).toMatchObject({ kind: 'InvalidArgumentError' });
  });

  it('does not echo unknown recipe fields from a foreign JSON file', () => {
    const r = inspectPublicRecipe({ recipe_json: JSON.stringify({ 'secret-customer-title.mp4': 1 }) });
    expect(JSON.stringify(parse(r))).not.toContain('secret-customer');
    expect(parse(r)).toMatchObject({ kind: 'InvalidRecipeError' });
  });
});

describe('path rules (23.5)', () => {
  it.each(['/etc/hosts', 'movie.mp4', 'a.zip.txt', 'noext'])('rejects %s without touching disk', (p) => {
    const r = inspectPublicRecipe({ path: p });
    expect(parse(r).kind).toBe('UnsupportedPathError');
    expect(JSON.stringify(parse(r))).not.toContain(p);
  });

  it('rejects a .json path for verify_sanitization, a directory, and a symlink to another file type', () => {
    expect(parse(verifySanitization({ pack_path: write('v.json', '{}') })).kind).toBe('UnsupportedPathError');
    const dir = join(tmp, 'dir.zip');
    mkdirSync(dir);
    expect(parse(verifySanitization({ pack_path: dir }))).toMatchObject({ kind: 'InputFileError', reason: 'not-a-file' });
    const target = write('plain.txt', 'secret');
    const link = join(tmp, 'link.zip');
    symlinkSync(target, link);
    expect(parse(verifySanitization({ pack_path: link })).kind).toBe('UnsupportedPathError');
  });

  it('reports a missing file without echoing its path', () => {
    const r = verifySanitization({ pack_path: join(tmp, 'missing.zip') });
    expect(parse(r)).toMatchObject({ kind: 'InputFileError', reason: 'not-found' });
    expect(JSON.stringify(parse(r))).not.toContain(tmp);
  });
});

describe('verify_sanitization', () => {
  it('returns a passing Media Provenance Report for a real F1 pack', () => {
    const r = verifySanitization({ pack_path: write('ok.zip', f1Pack()) });
    expect(r.ok).toBe(true);
    const d = parse(r);
    expect(d.title).toBe('Media Provenance Report');
    expect(d.overall).toBe('pass');
    expect(d.patchedSide).toBe('verified');
    expect(d.statement).toContain('not a cryptographic proof');
    expect(d.reports.broken.checks.length).toBeGreaterThan(0);
  });

  it('rejects a non-allowlisted entry without echoing its name or content', () => {
    const r = verifySanitization({
      pack_path: write('bad.zip', f1Pack({ 'customer-board-final.mp4': strToU8('PRIVATE-BYTES') })),
    });
    expect(r.ok).toBe(false);
    const text = JSON.stringify(parse(r));
    expect(parse(r)).toMatchObject({ kind: 'PackRejectedError', reason: 'entry-outside-allowlist' });
    expect(text).not.toContain('customer-board');
    expect(text).not.toContain('PRIVATE');
  });

  it('rejects bytes that are not a ZIP', () => {
    expect(parse(verifySanitization({ pack_path: write('junk.zip', 'not a zip at all, long enough 1234567890') }))).toMatchObject({
      kind: 'PackRejectedError',
      reason: 'archive-unreadable',
    });
  });
});

describe('graft_from_recipe', () => {
  it('returns sizes and SHA-256 values and no bytes', () => {
    const r = graftFromRecipe({ hash: 'p1.f1-tfdt-jump.1.0.0', donor_id: 'donor-video-2s', include_playlist: true });
    expect(r.ok).toBe(true);
    const d = parse(r);
    expect(d.files[0]).toMatchObject({ path: 'index.m3u8', role: 'playlist' });
    expect(d.files[1]).toMatchObject({ path: 'init.mp4', role: 'init' });
    const seg = d.files.find((f: any) => f.role === 'segment');
    expect(seg.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(seg.mdatMatchesDonorManifest).toBe(true);
    expect(d.allMdatMatchDonorManifest).toBe(true);
    expect(d.playlistText).toContain('#EXTM3U');
  });

  it('rejects a mismatched, unknown, or sample donor', () => {
    expect(parse(graftFromRecipe({ hash: 'p1.f1-tfdt-jump.1.0.0', donor_id: 'donor-av-beat' })).kind).toBe('DonorMismatchError');
    expect(parse(graftFromRecipe({ hash: 'p1.f1-tfdt-jump.1.0.0', donor_id: 'sample-confidential-board' })).kind).toBe('DonorMismatchError');
    expect(parse(graftFromRecipe({ hash: 'p1.f1-tfdt-jump.1.0.0', donor_id: '../x' })).kind).toBe('UnknownDonorError');
  });

  it('flags omitted segments for the F2 missing-segment counter-example', () => {
    const r = graftFromRecipe({ hash: 'p1.f2-missing-segment.1.0.0' });
    expect(r.ok).toBe(true);
    const d = parse(r);
    expect(d.counts.omittedSegmentCount).toBeGreaterThan(0);
    expect(d.files.some((f: any) => f.omitted === true && f.sha256 === undefined)).toBe(true);
  });

  it.each(builtInPresets.map((p) => presetShortCode(p) as string))('grafts and inspects preset %s', (code) => {
    expect(graftFromRecipe({ hash: code }).ok).toBe(true);
    expect(inspectPublicRecipe({ hash: code }).ok).toBe(true);
  });
});

describe('capResponse (23.6)', () => {
  it('leaves small bodies untouched', () => {
    expect(capResponse({ a: 1 })).toEqual({ text: '{"a":1}', truncated: false });
  });

  it('shortens the largest array deterministically and marks truncation', () => {
    const body = { items: Array.from({ length: 20000 }, (_, i) => ({ i, v: 'x'.repeat(10) })), small: [1, 2, 3] };
    const a = capResponse(body);
    const b = capResponse(body);
    expect(a).toEqual(b);
    expect(a.truncated).toBe(true);
    expect(utf8Length(a.text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const parsed = JSON.parse(a.text);
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncation.omitted[0].path).toBe('items');
    expect(parsed.small).toEqual([1, 2, 3]);
  });

  it('shortens long strings and never exceeds the cap', () => {
    const r = capResponse({ playlistText: 'é'.repeat(200000) });
    expect(utf8Length(r.text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(r.truncated).toBe(true);
  });
});

describe('MCP server over an in-memory transport', () => {
  it('lists exactly the three read-only tools and returns isError results', async () => {
    const server = createServer();
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['graft_from_recipe', 'inspect_public_recipe', 'verify_sanitization']);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.annotations?.openWorldHint).toBe(false);
    }
    const bad = await client.callTool({ name: 'verify_sanitization', arguments: { pack_path: 'movie.mp4' } });
    expect(bad.isError).toBe(true);
    const ok = await client.callTool({ name: 'inspect_public_recipe', arguments: { hash: 'p1.f1-tfdt-jump.1.0.0' } });
    expect(ok.isError).toBeUndefined();
    await client.close();
  });
});

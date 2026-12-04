import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { graftGhostStream } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { applyCandidatePatch } from '../src/patch.js';
import { builtInPresets, buildF3Recipe } from '../src/presets/index.js';
import {
  CHECK_BOX_ALLOWLIST,
  CHECK_LOG_SCAN,
  CHECK_MDAT_SHA256,
  CHECK_PLAYLIST_ALLOWLIST,
  CHECK_PLAYLIST_REGENERATION,
  CHECK_REGENERATION,
  CHECK_INIT_REGENERATION,
  CHECK_SEGMENT_COUNT,
  CHECK_SEGMENT_REGENERATION,
  CHECK_URL_FILENAME_SCAN,
  MEDIA_PROVENANCE_STATEMENT,
  renderReportJson,
  verifyProvenance,
} from '../src/provenance.js';
import type { MediaProvenanceReport, ProvenanceFiles } from '../src/provenance.js';
import { publicTimingDisclosure } from '../src/recipe/disclosure.js';
import type { TimelineRecipe } from '../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from './helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;
const R = (num: bigint, den = 1n) => ({ num, den });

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

const verify = (
  out: ProvenanceFiles,
  recipe: TimelineRecipe,
  options?: Parameters<typeof verifyProvenance>[3],
): MediaProvenanceReport => verifyProvenance(out, recipe, donorTemplate(recipe.donorId), options);

const failed = (r: MediaProvenanceReport): string[] => r.failures.map((f) => `${f.file}:${f.check}`);

/** `size + type + payload` box. */
function box(type: string, payload: Uint8Array = new Uint8Array(4)): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

const presets: Array<[string, TimelineRecipe]> = [
  ...builtInPresets.map((p): [string, TimelineRecipe] => [p.id, p.build()]),
  ['f3-negative-offset', buildF3Recipe(R(-1n, 4n), R(1n, 100n))],
];

describe('verifyProvenance: donor-grafted outputs pass', () => {
  it.each(presets)('%s passes every check', (_id, recipe) => {
    const out = graft(recipe);
    const report = verify(out, recipe);
    expect(report.failures).toEqual([]);
    expect(report.overall).toBe('pass');
    expect(report.checks.every((c) => c.pass)).toBe(true);
    // Every check family ran.
    const names = new Set(report.checks.map((c) => c.check));
    for (const n of [
      CHECK_REGENERATION,
      CHECK_PLAYLIST_REGENERATION,
      CHECK_INIT_REGENERATION,
      CHECK_SEGMENT_REGENERATION,
      CHECK_SEGMENT_COUNT,
      CHECK_MDAT_SHA256,
      CHECK_BOX_ALLOWLIST,
      CHECK_PLAYLIST_ALLOWLIST,
      CHECK_URL_FILENAME_SCAN,
    ]) {
      expect(names.has(n), n).toBe(true);
    }
  });

  it('the donor mdat really carries a URL string, and the scan correctly skips mdat payloads', () => {
    const donor = donorTemplate('donor-video-2s');
    const text = String.fromCharCode(...donor.segments[0]!);
    expect(text).toMatch(/https?:\/\//);
    const recipe = presets[0]![1];
    expect(verify(graft(recipe), recipe).overall).toBe('pass');
  });

  it('records an omitted segment (F2 counter-example) as omitted, not as a failure', () => {
    const recipe = builtInPresets.find((p) => p.id === 'f2-missing-segment')!.build();
    const out = graft(recipe);
    expect(out.mediaSegments[1]).toBeNull();
    const report = verify(out, recipe);
    expect(report.overall).toBe('pass');
    const row = report.checks.find((c) => c.file === 's2.m4s' && c.check === CHECK_MDAT_SHA256)!;
    expect(row).toMatchObject({ pass: true, detail: 'segment file omitted by the recipe' });
    // No box or string scan rows for the absent file.
    expect(report.checks.filter((c) => c.file === 's2.m4s').map((c) => c.check)).toEqual([
      CHECK_MDAT_SHA256,
      CHECK_SEGMENT_REGENERATION,
    ]);
  });

  it('fails when a segment is absent but the recipe expects the file, or supplied but the recipe omits it', () => {
    const present = builtInPresets.find((p) => p.id === 'f1-tfdt-jump')!.build();
    const out = graft(present);
    const removed = { ...out, mediaSegments: out.mediaSegments.map((b, i) => (i === 1 ? null : b)) };
    expect(failed(verify(removed, present))).toEqual(['s2.m4s:mdat-sha256', 's2.m4s:segment-regeneration']);

    const omitted = builtInPresets.find((p) => p.id === 'f2-missing-segment')!.build();
    const o = graft(omitted);
    const donorSeg = donorTemplate('donor-video-2s').segments[1]!;
    const added = { ...o, mediaSegments: o.mediaSegments.map((b, i) => (i === 1 ? donorSeg : b)) };
    expect(failed(verify(added, omitted))).toEqual(['s2.m4s:segment-regeneration']);
  });

  it('verifies the patched output with the same checks (Requirement 13.6)', () => {
    const recipe = builtInPresets.find((p) => p.id === 'f1-tfdt-jump')!.build();
    const r = applyCandidatePatch(graft(recipe), 'F1');
    if ('kind' in r) throw new Error('patch failed');
    expect(verify(r.output, r.output.recipe).overall).toBe('pass');
    // The patched files do not match the broken recipe: the playlist regeneration check catches it.
    expect(failed(verify(r.output, recipe))).toEqual(['index.m3u8:playlist-regeneration']);
  });

  it('accepts files extracted from a pack, with their own names', () => {
    const recipe = presets[0]![1];
    const out = graft(recipe);
    const files: ProvenanceFiles = {
      playlistText: out.playlistText,
      initSegment: out.initSegment,
      mediaSegments: out.mediaSegments,
      playlistFile: 'broken/index.m3u8',
      initFile: 'broken/init.mp4',
      segmentFileNames: out.segmentFileNames.map((n) => `broken/${n}`),
    };
    const report = verify(files, recipe);
    expect(report.overall).toBe('pass');
    expect(report.checks.map((c) => c.file)).toContain('broken/s4.m4s');
  });
});

describe('verifyProvenance: failures list every failing file and check', () => {
  const recipe = presets[0]![1];

  it('tampered mdat byte', () => {
    const out = graft(recipe);
    const bad = new Uint8Array(out.mediaSegments[2]!);
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff; // the last byte belongs to the mdat payload
    const segments = out.mediaSegments.map((b, i) => (i === 2 ? bad : b));
    const report = verify({ ...out, mediaSegments: segments }, recipe);
    expect(report.overall).toBe('fail');
    expect(failed(report)).toEqual(['s3.m4s:mdat-sha256', 's3.m4s:segment-regeneration']);
    expect(report.checks.filter((c) => c.file === 's1.m4s').every((c) => c.pass)).toBe(true);
  });

  it('injected udta box in the init segment', () => {
    const out = graft(recipe);
    const init = concat(out.initSegment, box('udta', box('meta')));
    const report = verify({ ...out, initSegment: init }, recipe);
    expect(report.overall).toBe('fail');
    expect(failed(report)).toEqual(['init.mp4:init-regeneration', 'init.mp4:box-allowlist']);
    expect(report.checks.find((c) => c.check === CHECK_BOX_ALLOWLIST && !c.pass)!.detail).toBe(
      'box outside allowlist: udta',
    );
  });

  it('the unstripped donor init (with its udta/meta) fails', () => {
    const out = graft(recipe);
    const donor = donorTemplate('donor-video-2s');
    const report = verify({ ...out, initSegment: donor.initBytes }, recipe);
    expect(report.overall).toBe('fail');
    expect(failed(report)).toContain('init.mp4:box-allowlist');
    expect(failed(report)).toContain('init.mp4:init-regeneration');
  });

  it('injected meta box inside a segment', () => {
    const out = graft(recipe);
    const seg = concat(out.mediaSegments[0]!, box('meta'));
    const segments = out.mediaSegments.map((b, i) => (i === 0 ? seg : b));
    const report = verify({ ...out, mediaSegments: segments }, recipe);
    expect(failed(report)).toEqual(['s1.m4s:segment-regeneration', 's1.m4s:box-allowlist']);
  });

  it('URL or filename injected into a generated log', () => {
    const out = graft(recipe);
    const logs = {
      'a-clean.log': 'loaded index.m3u8, init.mp4 and s1.m4s in 12 ms',
      'b-url.log': 'GET https://cdn.customer.example/vod/q4-board.mp4 200',
      'c-file.log': 'opened /Users/alice/Videos/Q4_Board.mov',
      'd-name.log': 'segment q4_board_0001.m4s buffered',
    };
    const report = verify(out, recipe, { logs });
    expect(report.overall).toBe('fail');
    expect(failed(report)).toEqual([
      'b-url.log:log-url-filename-scan',
      'c-file.log:log-url-filename-scan',
      'd-name.log:log-url-filename-scan',
    ]);
    expect(report.checks.find((c) => c.file === 'a-clean.log')!.pass).toBe(true);
    // The report never repeats the offending text.
    const json = renderReportJson(report);
    for (const secret of ['customer.example', 'q4-board', 'alice', 'Q4_Board', 'q4_board_0001']) {
      expect(json).not.toContain(secret);
    }
  });

  it('log check name is fixed for a log row', () => {
    const report = verify(graft(recipe), recipe, { logs: { 'x.log': 'ok' } });
    expect(report.checks.at(-1)).toEqual({ file: 'x.log', check: CHECK_LOG_SCAN, pass: true });
  });

  it('mismatched playlist', () => {
    const out = graft(recipe);
    const report = verify({ ...out, playlistText: out.playlistText.replace('#EXTINF:2.000', '#EXTINF:2.500') }, recipe);
    expect(failed(report)).toEqual(['index.m3u8:playlist-regeneration']);
    expect(report.checks.find((c) => !c.pass)!.detail).toMatch(/^differs from regeneration at character \d+$/);
  });

  it('playlist with a foreign tag, a customer URI and a URL', () => {
    const out = graft(recipe);
    const text = `${out.playlistText.replace('s2.m4s', 'https://cdn.example.org/board_2.m4s')}#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n`;
    const report = verify({ ...out, playlistText: text }, recipe);
    expect(failed(report)).toEqual([
      'index.m3u8:playlist-regeneration',
      'index.m3u8:playlist-allowlist',
      'index.m3u8:url-filename-scan',
    ]);
  });

  it('wrong segment count and a garbage segment do not throw', () => {
    const out = graft(recipe);
    const report = verify({ ...out, mediaSegments: [new Uint8Array([1, 2, 3]), ...out.mediaSegments.slice(1, 3)] }, recipe);
    expect(report.overall).toBe('fail');
    expect(failed(report)).toContain('index.m3u8:segment-count');
    expect(failed(report)).toContain('s1.m4s:mdat-sha256');
    expect(failed(report)).toContain('s4.m4s:mdat-sha256');
  });

  it('a manifestEntry with other hashes fails every mdat check', () => {
    const out = graft(recipe);
    const donor = donorTemplate('donor-video-2s');
    const manifestEntry = {
      segments: donor.integrity.segments.map((s) => ({ ...s, mdatSha256: '0'.repeat(64) })),
    };
    const report = verify(out, recipe, { manifestEntry });
    expect(failed(report)).toEqual(out.segmentFileNames.map((n) => `${n}:mdat-sha256`));
  });

  it('a recipe the donor cannot build fails the regeneration check without throwing', () => {
    const out = graft(recipe);
    const bad: TimelineRecipe = { ...recipe, donorId: 'donor-av-beat' };
    const report = verifyProvenance(out, bad, donorTemplate('donor-video-2s'));
    expect(report.overall).toBe('fail');
    expect(report.checks[0]).toMatchObject({ file: 'recipe', check: CHECK_REGENERATION, pass: false });
    expect(report.baseShift.perTrackTicks).toEqual({});
  });
});

describe('Media Provenance Report content', () => {
  it('uses the fixed wording and lists the disclosure and the baseShift (Requirements 14.4, 14.6, 14.8, 10.10)', () => {
    const recipe = presets.find(([id]) => id === 'f3-negative-offset')![1];
    const out = graft(recipe);
    const report = verify(out, recipe);

    expect(report.title).toBe('Media Provenance Report');
    expect(report.statement).toBe(MEDIA_PROVENANCE_STATEMENT);
    expect(report.statement).toContain('Media Provenance Report');
    expect(report.statement).toContain('disclosed publicly');
    expect(report.statement).toContain('not a cryptographic proof against timing side channels');

    expect(report.publicTimingDisclosure).toEqual(publicTimingDisclosure(recipe));
    expect(report.publicTimingDisclosure.items.some((i) => i.field === 'baseShift')).toBe(true);

    // A negative F3 offset needs a non-zero baseShift; the report carries it in seconds and per-track ticks.
    expect(out.baseShift.seconds.num).not.toBe(0n);
    expect(report.baseShift.seconds).toEqual(out.baseShift.seconds);
    expect(Object.keys(report.baseShift.perTrackTicks).sort()).toEqual(['1', '2']);
    for (const [trackId, ticks] of Object.entries(out.baseShift.perTrackTicks)) {
      expect(report.baseShift.perTrackTicks[Number(trackId)]).toBe(ticks.toString());
    }
    const json = JSON.parse(renderReportJson(report)) as {
      baseShift: { seconds: { num: string; den: string }; perTrackTicks: Record<string, string> };
    };
    expect(json.baseShift.seconds).toEqual({ num: out.baseShift.seconds.num.toString(), den: out.baseShift.seconds.den.toString() });
    expect(json.baseShift.perTrackTicks['2']).toBe(out.baseShift.perTrackTicks[2]!.toString());
  });

  it('a zero baseShift is recorded as 0/1 with zero ticks', () => {
    const recipe = presets[0]![1];
    const report = verify(graft(recipe), recipe);
    expect(report.baseShift.seconds).toEqual(R(0n));
    expect(report.baseShift.perTrackTicks).toEqual({ 1: '0' });
  });

  it('identical inputs give byte-identical report JSON (Requirement 14.7), failures included', () => {
    for (const [, recipe] of presets) {
      const out = graft(recipe);
      const a = renderReportJson(verify(out, recipe));
      const b = renderReportJson(verify(graft(recipe), recipe));
      expect(a).toBe(b);
    }
    const recipe = presets[0]![1];
    const out = graft(recipe);
    const logs = { 'z.log': 'http://x.test/a.mp4', 'a.log': 'fine' };
    const reversed = { 'a.log': 'fine', 'z.log': 'http://x.test/a.mp4' };
    const bad = { ...out, playlistText: `${out.playlistText}#EXT-X-FOO\n` };
    expect(renderReportJson(verify(bad, recipe, { logs }))).toBe(renderReportJson(verify(bad, recipe, { logs: reversed })));
  });

  it('renders sorted keys and BigInt as decimal strings', () => {
    const recipe = presets[0]![1];
    const json = renderReportJson(verify(graft(recipe), recipe));
    expect(json.endsWith('}\n')).toBe(true);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...Object.keys(parsed)].sort());
    expect(json).not.toMatch(/\d+n\b/);
  });
});

/** Task 12.4: launcher embedded-segment check of `verifyProvenance` (Requirements 14.9, 16.6). */
import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { graftGhostStream } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { generateLauncher } from '../src/launcher.js';
import { applyCandidatePatch } from '../src/patch.js';
import { buildF1Recipe } from '../src/presets/f1.js';
import { buildF2CounterExampleRecipe } from '../src/presets/f2.js';
import {
  CHECK_LAUNCHER_DECODE,
  CHECK_LAUNCHER_MDAT_SHA256,
  CHECK_LAUNCHER_SEGMENT_EQUALS,
  renderReportJson,
  verifyProvenance,
} from '../src/provenance.js';
import type { MediaProvenanceReport, VerifyProvenanceOptions } from '../src/provenance.js';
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

/** Pack-style launcher segments of one output (`<side>/init.mp4`, `<side>/sN.m4s`; omitted segments absent). */
function sideSegments(side: string, out: GhostStreamOutput): Record<string, Uint8Array> {
  const segments: Record<string, Uint8Array> = { [`${side}/init.mp4`]: out.initSegment };
  out.mediaSegments.forEach((bytes, i) => {
    if (bytes !== null) segments[`${side}/${out.segmentFileNames[i]!}`] = bytes;
  });
  return segments;
}

function launcherFor(
  recipe: TimelineRecipe,
  broken: GhostStreamOutput,
  patched: GhostStreamOutput,
  mutate: (segments: Record<string, Uint8Array>) => void = () => {},
): string {
  const segments = { ...sideSegments('broken', broken), ...sideSegments('patched', patched) };
  mutate(segments);
  const html = generateLauncher({
    recipe: canonicalRecipeJson(recipe),
    playlists: { 'broken/index.m3u8': broken.playlistText, 'patched/index.m3u8': patched.playlistText },
    segments,
  });
  if (typeof html !== 'string') throw new Error(`launcher failed: ${JSON.stringify(html)}`);
  return html;
}

const f1 = (() => {
  const recipe = buildF1Recipe();
  const broken = graft(recipe);
  const patched = applyCandidatePatch(broken, 'F1');
  if ('kind' in patched) throw new Error('patch failed');
  return { recipe, broken, patched: patched.output, donor: donorTemplate(recipe.donorId) };
})();

const verify = (
  files: GhostStreamOutput,
  html: string | undefined,
  extra: Partial<VerifyProvenanceOptions> = {},
): MediaProvenanceReport =>
  verifyProvenance(files, f1.recipe, f1.donor, html === undefined ? extra : { launcherHtml: html, ...extra });

const rows = (r: MediaProvenanceReport, check: string) => r.checks.filter((c) => c.check === check);
const failed = (r: MediaProvenanceReport): string[] => r.failures.map((f) => `${f.file}:${f.check}`);

describe('verifyProvenance launcher check', () => {
  it('adds no rows and leaves the report unchanged without launcherHtml', () => {
    const plain = verify(f1.broken, undefined);
    expect(plain.checks.some((c) => c.file.startsWith('launcher.html'))).toBe(false);
    const withLauncher = verify(f1.broken, launcherFor(f1.recipe, f1.broken, f1.patched));
    expect(withLauncher.checks.slice(0, plain.checks.length)).toEqual(plain.checks);
  });

  it('passes for an F1 pack launcher, for the broken and the patched side', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched);
    const report = verify(f1.broken, html);
    expect(report.overall).toBe('pass');
    expect(rows(report, CHECK_LAUNCHER_DECODE)).toEqual([
      { file: 'launcher.html', check: CHECK_LAUNCHER_DECODE, pass: true },
    ]);
    // init + 4 segments
    expect(rows(report, CHECK_LAUNCHER_SEGMENT_EQUALS).map((c) => c.file)).toEqual([
      'launcher.html#broken/init.mp4',
      'launcher.html#broken/s1.m4s',
      'launcher.html#broken/s2.m4s',
      'launcher.html#broken/s3.m4s',
      'launcher.html#broken/s4.m4s',
    ]);
    expect(rows(report, CHECK_LAUNCHER_MDAT_SHA256)).toHaveLength(4);
    expect(report.checks.filter((c) => c.file.startsWith('launcher.html')).every((c) => c.pass)).toBe(true);

    // The patched output is verified against its own (patched) recipe via launcherSide.
    const patchedReport = verifyProvenance(f1.patched, f1.patched.recipe, f1.donor, {
      launcherHtml: html,
      launcherSide: 'patched',
    });
    expect(patchedReport.overall).toBe('pass');
    expect(rows(patchedReport, CHECK_LAUNCHER_SEGMENT_EQUALS)[0]!.file).toBe('launcher.html#patched/init.mp4');
  });

  it('accepts pack-prefixed supplied names and derives the side from the prefix', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched);
    const report = verifyProvenance(
      {
        playlistText: f1.patched.playlistText,
        initSegment: f1.patched.initSegment,
        mediaSegments: f1.patched.mediaSegments,
        segmentFileNames: f1.patched.segmentFileNames.map((n) => `patched/${n}`),
        initFile: 'patched/init.mp4',
        playlistFile: 'patched/index.m3u8',
      },
      f1.patched.recipe,
      f1.donor,
      { launcherHtml: html },
    );
    expect(report.checks.filter((c) => c.file.startsWith('launcher.html')).every((c) => c.pass)).toBe(true);
    expect(rows(report, CHECK_LAUNCHER_SEGMENT_EQUALS)).toHaveLength(5);
  });

  it('does not fail when the launcher also carries segments of the other side', () => {
    const tampered = launcherFor(f1.recipe, f1.broken, f1.patched, (s) => {
      s['patched/s2.m4s'] = Uint8Array.from([1, 2, 3]);
    });
    expect(verify(f1.broken, tampered).overall).toBe('pass');
  });

  it('fails a tampered embedded segment, naming launcher.html and the segment', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched, (s) => {
      const copy = s['broken/s2.m4s']!.slice();
      copy[copy.length - 1] = copy[copy.length - 1]! ^ 0xff; // last byte is inside mdat
      s['broken/s2.m4s'] = copy;
    });
    const report = verify(f1.broken, html);
    expect(report.overall).toBe('fail');
    // Equality and manifest hash both detect it.
    expect(failed(report)).toEqual([
      `launcher.html#broken/s2.m4s:${CHECK_LAUNCHER_SEGMENT_EQUALS}`,
      `launcher.html#broken/s2.m4s:${CHECK_LAUNCHER_MDAT_SHA256}`,
    ]);
    const row = rows(report, CHECK_LAUNCHER_SEGMENT_EQUALS).find((c) => !c.pass)!;
    expect(row.detail).toMatch(/differs from the supplied file at byte \d+/);
  });

  it('fails an embedded init that differs from the supplied init', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched, (s) => {
      const copy = s['broken/init.mp4']!.slice();
      copy[copy.length - 1] = copy[copy.length - 1]! ^ 0x01;
      s['broken/init.mp4'] = copy;
    });
    expect(failed(verify(f1.broken, html))).toEqual([`launcher.html#broken/init.mp4:${CHECK_LAUNCHER_SEGMENT_EQUALS}`]);
  });

  it('fails an embedded mdat hash mismatch even when the supplied file carries the same bytes', () => {
    // Both the supplied file and the embedded copy hold the altered mdat: only the manifest hash catches it.
    const altered = f1.broken.mediaSegments.map((b) => (b === null ? b : b.slice()));
    const seg = altered[0]!;
    seg[seg.length - 1] = seg[seg.length - 1]! ^ 0xff;
    const files: GhostStreamOutput = { ...f1.broken, mediaSegments: altered };
    const html = launcherFor(f1.recipe, files, f1.patched);
    const report = verify(files, html);
    expect(failed(report)).toContain(`launcher.html#broken/s1.m4s:${CHECK_LAUNCHER_MDAT_SHA256}`);
    expect(failed(report)).not.toContain(`launcher.html#broken/s1.m4s:${CHECK_LAUNCHER_SEGMENT_EQUALS}`);
    const row = rows(report, CHECK_LAUNCHER_MDAT_SHA256).find((c) => !c.pass)!;
    expect(row.detail).toBe('embedded mdat SHA-256 differs from the donor manifest');
  });

  it('fails a supplied segment that the launcher does not embed', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched, (s) => {
      delete s['broken/s3.m4s'];
    });
    const report = verify(f1.broken, html);
    expect(failed(report)).toEqual([
      `launcher.html#broken/s3.m4s:${CHECK_LAUNCHER_SEGMENT_EQUALS}`,
      `launcher.html#broken/s3.m4s:${CHECK_LAUNCHER_MDAT_SHA256}`,
    ]);
  });

  it('fails an embedded segment that has no supplied counterpart, and one outside both sides', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched, (s) => {
      s['broken/s9.m4s'] = s['broken/s1.m4s']!;
      s['stray/s1.m4s'] = s['broken/s1.m4s']!;
    });
    const report = verify(f1.broken, html);
    expect(failed(report)).toEqual([
      `launcher.html#broken/s9.m4s:${CHECK_LAUNCHER_SEGMENT_EQUALS}`,
      `launcher.html#stray/s1.m4s:${CHECK_LAUNCHER_SEGMENT_EQUALS}`,
    ]);
  });

  it('treats an omitted segment (F2 counter-example) as passing when not embedded and failing when embedded', () => {
    const recipe = buildF2CounterExampleRecipe(1);
    const out = graft(recipe);
    const omitted = out.mediaSegments.findIndex((b) => b === null);
    expect(omitted).toBeGreaterThanOrEqual(0);
    const donor = donorTemplate(recipe.donorId);
    const base = {
      recipe: canonicalRecipeJson(recipe),
      playlists: { 'broken/index.m3u8': out.playlistText },
    };
    const clean = generateLauncher({ ...base, segments: sideSegments('broken', out) }) as string;
    expect(verifyProvenance(out, recipe, donor, { launcherHtml: clean }).overall).toBe('pass');

    const name = out.segmentFileNames[omitted]!;
    const extra = generateLauncher({
      ...base,
      segments: { ...sideSegments('broken', out), [`broken/${name}`]: Uint8Array.from([0]) },
    }) as string;
    expect(failed(verifyProvenance(out, recipe, donor, { launcherHtml: extra }))).toEqual([
      `launcher.html#broken/${name}:${CHECK_LAUNCHER_SEGMENT_EQUALS}`,
    ]);
  });

  it('fails a launcher that does not decode, naming launcher.html', () => {
    const report = verify(f1.broken, '<html>no data here</html>');
    expect(report.overall).toBe('fail');
    expect(report.failures).toEqual([{ file: 'launcher.html', check: CHECK_LAUNCHER_DECODE }]);
    expect(report.checks.filter((c) => c.file.startsWith('launcher.html'))).toHaveLength(1);
  });

  it('is deterministic: the same inputs render byte-identical report JSON', () => {
    const html = launcherFor(f1.recipe, f1.broken, f1.patched);
    expect(renderReportJson(verify(f1.broken, html))).toBe(renderReportJson(verify(f1.broken, html)));
    const bad = launcherFor(f1.recipe, f1.broken, f1.patched, (s) => {
      delete s['broken/s1.m4s'];
    });
    expect(renderReportJson(verify(f1.broken, bad))).toBe(renderReportJson(verify(f1.broken, bad)));
  });
});

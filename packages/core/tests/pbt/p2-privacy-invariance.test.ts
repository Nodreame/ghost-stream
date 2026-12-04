/**
 * Feature: ghost-stream, Property 2
 *
 * P2: Media provenance and privacy invariance.
 *
 * For customer fixtures that share one timing structure and differ arbitrarily in `mdat` bytes, filenames,
 * CDN domains, playlist URIs and `udta`/`meta` box contents:
 *
 * 1. `extractRecipe` yields the same canonical recipe for every fixture (and the one an independent oracle,
 *    the F1 / F3 preset builder, gives for that timing structure).
 * 2. Grafting that recipe onto the public donor yields output whose per-segment `mdat` SHA-256 equals the
 *    donor manifest value. The output is byte-identical for every fixture.
 * 3. No injected filename, CDN domain, playlist token or private box / `mdat` content appears as a byte
 *    substring of the output (init, segments, playlist, Media Provenance Report JSON, recipe JSON).
 * 4. `verifyProvenance` returns an overall `pass`.
 *
 * Fixtures are built with `tests/helpers/fmp4-builder.ts` and fed through the real pipeline:
 * `parsePlaylist` / `parseInitSegment` / `parseMediaSegment` -> `buildParsedCustomerStream` ->
 * `extractRecipe` -> `graftGhostStream` -> `verifyProvenance`.
 *
 * Two timing structures are used: an F1-like one (`donor-video-2s`, one video track, timescale 1000, a
 * +1.25 s `tfdt` jump on segment 2) and an F3-like one (`donor-av-beat`, video 90000 + audio 48000 with a
 * +40 ms audio offset and +10 ms per segment drift). Customer track IDs and timescales equal the donor's, so
 * the extracted recipe is graftable as is.
 *
 * Every private string carries a rare prefix (`zq...`) plus 8-16 random characters, so an accidental match
 * with donor bytes is not a realistic outcome. A non-vacuity test checks the same strings ARE present in the
 * customer inputs, and that `verifyProvenance` rejects the raw customer files.
 *
 * Failure reporting: `fc.assert` runs with `verbose`, so a failure prints the seed, the replay path and the
 * shrunk counterexample. Replay with `FC_SEED=<seed> FC_PATH=<path> pnpm test:pbt`.
 *
 * **Validates: Requirements 25.1, 25.2, 25.3, 25.4, 25.5, 25.6, 5.2, 6.1, 6.2, 6.3, 6.4, 6.6, 6.7, 7.1, 7.7,
 * 14.1, 14.2, 14.3, 14.5, 14.7, 14.8**
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { graftGhostStream } from '../../src/graft.js';
import type { GhostStreamOutput } from '../../src/graft.js';
import { sha256Hex } from '../../src/hash/sha256.js';
import { parsePlaylist } from '../../src/hls/parse.js';
import {
  extractMdatPayloads,
  parseInitSegment,
  parseMediaSegment,
} from '../../src/isobmff/index.js';
import { buildF1Recipe } from '../../src/presets/f1.js';
import { buildF3Recipe } from '../../src/presets/f3.js';
import { renderReportJson, verifyProvenance } from '../../src/provenance.js';
import { buildParsedCustomerStream, extractRecipe } from '../../src/recipe/extract.js';
import { canonicalRecipeJson } from '../../src/recipe/index.js';
import type { TimelineRecipe } from '../../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';
import { buildFmp4 } from '../helpers/fmp4-builder.js';
import type {
  BoxSizeMode,
  ExtraBoxSpec,
  SampleSpec,
  SegmentScenario,
  TrackSpec,
  TrafSpec,
} from '../helpers/fmp4-builder.js';

const NUM_RUNS = 100;
const FC_SEED = process.env['FC_SEED'];
const FC_PATH = process.env['FC_PATH'];
const fcParams = (numRuns: number): fc.Parameters<unknown> => ({
  numRuns,
  verbose: fc.VerbosityLevel.Verbose, // print the seed, replay path and shrunk counterexample on failure
  ...(FC_SEED !== undefined ? { seed: Number(FC_SEED) } : {}),
  ...(FC_PATH !== undefined ? { path: FC_PATH } : {}),
});

// ---------------------------------------------------------------------------------------------
// Public donors, loaded once outside the property loop
// ---------------------------------------------------------------------------------------------

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

type Kind = 'F1' | 'F3';
const DONOR_ID: Record<Kind, string> = { F1: 'donor-video-2s', F3: 'donor-av-beat' };
const DONORS: Record<Kind, DonorTemplate> = {
  F1: donorTemplate(DONOR_ID.F1),
  F3: donorTemplate(DONOR_ID.F3),
};

// ---------------------------------------------------------------------------------------------
// Fixed timing structures (the only thing the customer fixtures share)
// ---------------------------------------------------------------------------------------------

/** F1-like: 4 x 2.0 s segments on `donor-video-2s`, `tfdt` 0, 3.25, 5.25, 7.25 s at timescale 1000. */
const F1_TFDT = [0n, 3250n, 5250n, 7250n];
const F1_TOTAL = 2000;
const F1_EXTINF = '2.000';

/** F3-like: `donor-av-beat` video (track 1, 90000) and audio (track 2, 48000). */
const F3_VIDEO_TFDT = [0n, 174720n, 347520n, 520320n];
const F3_VIDEO_TOTALS = [174720, 172800, 172800, 172800];
const F3_AUDIO_BASE_TFDT = [0n, 93184n, 185344n, 277504n];
const F3_AUDIO_TOTAL = 92160;
const F3_EXTINF = '1.920';
const F3_OFFSET_TICKS = 1920n; // +40 ms at 48000
const F3_DRIFT_TICKS = 480n; // +10 ms per segment at 48000

const SEGMENT_COUNT = 4;

// ---------------------------------------------------------------------------------------------
// Private content
// ---------------------------------------------------------------------------------------------

interface SegmentPrivate {
  mdat: number[];
  udta: number[];
  meta: number[];
  sampleCount: number;
  tfdtVersion: 0 | 1;
  baseIsMoof: boolean;
}

interface PrivateContent {
  host: string;
  dir: string;
  stem: string;
  query: string;
  mediaSequence: number;
  moovUdta: number[];
  moovMeta: number[];
  trakUdta: number[];
  mdhdVersion: 0 | 1;
  tkhdVersion: 0 | 1;
  leadingStyp: boolean;
  trailingFree: boolean;
  lastMdatSizeMode: BoxSizeMode;
  segments: SegmentPrivate[];
}

const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

const ALNUM = [...'abcdefghijklmnopqrstuvwxyz0123456789'];
const tokenArb = fc.stringOf(fc.constantFrom(...ALNUM), { minLength: 8, maxLength: 16 });
const noiseArb = fc.uint8Array({ minLength: 0, maxLength: 40 }).map((a) => Array.from(a));
const blobArb = (prefix: string): fc.Arbitrary<number[]> =>
  fc.tuple(tokenArb, noiseArb).map(([t, n]) => [...ascii(`${prefix}-${t}`), ...n]);
const version01 = fc.constantFrom<0 | 1>(0, 1);

const segmentPrivateArb: fc.Arbitrary<SegmentPrivate> = fc.record({
  mdat: blobArb('zqmdat'),
  udta: blobArb('zqsegudta'),
  meta: blobArb('zqsegmeta'),
  sampleCount: fc.integer({ min: 1, max: 4 }),
  tfdtVersion: version01,
  baseIsMoof: fc.boolean(),
});

const privateContentArb: fc.Arbitrary<PrivateContent> = fc.record({
  host: tokenArb.map((t) => `zqcdn-${t}.edge.example.net`),
  dir: tokenArb.map((t) => `zqdir-${t}`),
  stem: tokenArb.map((t) => `zqfile-${t}`),
  query: tokenArb.map((t) => `zqtok-${t}`),
  mediaSequence: fc.integer({ min: 0, max: 100_000 }),
  moovUdta: blobArb('zqudta'),
  moovMeta: blobArb('zqmeta'),
  trakUdta: blobArb('zqtrakudta'),
  mdhdVersion: version01,
  tkhdVersion: version01,
  leadingStyp: fc.boolean(),
  trailingFree: fc.boolean(),
  lastMdatSizeMode: fc.constantFrom<BoxSizeMode>('normal', 'large', 'toEnd'),
  segments: fc.array(segmentPrivateArb, { minLength: SEGMENT_COUNT, maxLength: SEGMENT_COUNT }),
});

/** Content without any distinctive token: the reference fixture the generated ones are compared with. */
const NEUTRAL: PrivateContent = {
  host: 'media.example.net',
  dir: 'vod',
  stem: 'clip',
  query: 'k=1',
  mediaSequence: 0,
  moovUdta: [1, 2, 3, 4],
  moovMeta: [5, 6, 7, 8],
  trakUdta: [9, 10, 11, 12],
  mdhdVersion: 0,
  tkhdVersion: 0,
  leadingStyp: false,
  trailingFree: false,
  lastMdatSizeMode: 'normal',
  segments: Array.from({ length: SEGMENT_COUNT }, () => ({
    mdat: [0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4],
    udta: [1, 1, 1, 1],
    meta: [2, 2, 2, 2],
    sampleCount: 2,
    tfdtVersion: 0 as const,
    baseIsMoof: true,
  })),
};

// ---------------------------------------------------------------------------------------------
// Customer fixture builder (real fMP4 bytes and a real playlist, parsed by the real parsers later)
// ---------------------------------------------------------------------------------------------

interface CustomerFixture {
  kind: Kind;
  initBytes: Uint8Array;
  segmentBytes: Uint8Array[];
  playlistText: string;
  /** Every distinctive private byte sequence injected into this fixture. */
  secrets: Uint8Array[];
}

/** Split `total` into `n` parts that sum to `total` (the last part takes the remainder). */
function splitTotal(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const parts = new Array<number>(n).fill(base);
  parts[n - 1] = total - base * (n - 1);
  return parts;
}

const sampleSpec = (duration: number, size: number): SampleSpec => ({
  duration,
  size,
  flags: 0,
  compositionOffset: 0,
});

function trafSpec(
  trackId: number,
  tfdtVersion: 0 | 1,
  baseIsMoof: boolean,
  baseMediaDecodeTime: bigint,
  samples: SampleSpec[],
): TrafSpec {
  return {
    trackId,
    tfdtVersion,
    baseMediaDecodeTime,
    baseIsMoof,
    truns: [
      {
        version: 0,
        samples,
        durationFromTrun: true,
        sizeFromTrun: true,
        flagsFromTrun: false,
        withCompositionOffsets: false,
      },
    ],
  };
}

function buildCustomer(kind: Kind, c: PrivateContent): CustomerFixture {
  const trackSpec = (trackId: number, timescale: number): TrackSpec => ({
    trackId,
    timescale,
    mdhdVersion: c.mdhdVersion,
    tkhdVersion: c.tkhdVersion,
    trex: { duration: 0, size: 0, flags: 0 },
  });
  const tracks = kind === 'F1' ? [trackSpec(1, 1000)] : [trackSpec(1, 90000), trackSpec(2, 48000)];

  const initBoxes: ExtraBoxSpec[] = [
    { type: 'udta', payload: c.moovUdta },
    { type: 'meta', payload: [0, 0, 0, 0, ...c.moovMeta] },
  ];

  const built = c.segments.map((seg, k) => {
    const videoTotal = kind === 'F1' ? F1_TOTAL : F3_VIDEO_TOTALS[k]!;
    const videoTfdt = kind === 'F1' ? F1_TFDT[k]! : F3_VIDEO_TFDT[k]!;
    const durations = splitTotal(videoTotal, seg.sampleCount);
    const sizes = splitTotal(seg.mdat.length, seg.sampleCount);
    const trafs: TrafSpec[] = [
      trafSpec(
        1,
        seg.tfdtVersion,
        seg.baseIsMoof,
        videoTfdt,
        durations.map((d, i) => sampleSpec(d, sizes[i]!)),
      ),
    ];
    if (kind === 'F3') {
      const audioTfdt = F3_AUDIO_BASE_TFDT[k]! + F3_OFFSET_TICKS + F3_DRIFT_TICKS * BigInt(k);
      const half = F3_AUDIO_TOTAL / 2;
      trafs.push(
        trafSpec(2, seg.tfdtVersion, seg.baseIsMoof, audioTfdt, [sampleSpec(half, 3), sampleSpec(half, 3)]),
      );
    }
    const scenario: SegmentScenario = {
      tracks,
      moofs: [{ sequenceNumber: k + 1, trafs }],
      leadingStyp: c.leadingStyp,
      trailingFree: c.trailingFree,
      moofLarge: false,
      lastMdatSizeMode: c.lastMdatSizeMode,
      mdatPayload: seg.mdat,
      privateMoovBoxes: initBoxes,
      privateTrakBoxes: [{ type: 'udta', payload: c.trakUdta }],
      privateSegmentBoxes: [
        { type: 'udta', payload: seg.udta },
        { type: 'meta', payload: [0, 0, 0, 0, ...seg.meta] },
      ],
    };
    return buildFmp4(scenario);
  });

  const uri = (name: string): string => `https://${c.host}/${c.dir}/${name}?${c.query}`;
  const extinf = kind === 'F1' ? F1_EXTINF : F3_EXTINF;
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    `#EXT-X-MEDIA-SEQUENCE:${c.mediaSequence}`,
    `#EXT-X-CUSTOMER-TAG:${c.stem}`,
    `#EXT-X-MAP:URI="${uri(`${c.stem}_init.mp4`)}"`,
  ];
  for (let k = 0; k < SEGMENT_COUNT; k++) {
    lines.push(`#EXTINF:${extinf},${c.stem}`, uri(`${c.stem}_${k}.m4s`));
  }
  lines.push('#EXT-X-ENDLIST', '');

  const secrets: number[][] = [
    ascii(c.host),
    ascii(c.dir),
    ascii(c.stem),
    ascii(c.query),
    c.moovUdta,
    c.moovMeta,
    c.trakUdta,
    ...c.segments.flatMap((s) => [s.mdat, s.udta, s.meta]),
  ];
  return {
    kind,
    initBytes: built[0]!.init,
    segmentBytes: built.map((b) => b.segment),
    playlistText: lines.join('\n'),
    secrets: secrets.map((s) => Uint8Array.from(s)),
  };
}

// ---------------------------------------------------------------------------------------------
// Pipeline under test
// ---------------------------------------------------------------------------------------------

function must<T>(value: T | { kind: string }, what: string): T {
  if (isTypedError(value)) throw new Error(`${what} failed: ${JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))}`);
  return value as T;
}

/** Parse the customer files with the real parsers and extract the recipe (the privacy boundary). */
function extractFrom(fixture: CustomerFixture): TimelineRecipe {
  const init = must(parseInitSegment(fixture.initBytes), 'parseInitSegment');
  const playlist = must(parsePlaylist(fixture.playlistText), 'parsePlaylist');
  const segments = fixture.segmentBytes.map((b, i) => must(parseMediaSegment(b, init), `parseMediaSegment[${i}]`));
  const stream = must(buildParsedCustomerStream(init, playlist, segments), 'buildParsedCustomerStream');
  return must(extractRecipe(stream, fixture.kind), 'extractRecipe');
}

function graft(recipe: TimelineRecipe, kind: Kind): GhostStreamOutput {
  return must(graftGhostStream(recipe, DONORS[kind]), 'graftGhostStream');
}

/** Oracle: the preset builders know these timing structures independently of the extractor. */
function presetRecipe(kind: Kind): TimelineRecipe {
  return kind === 'F1'
    ? buildF1Recipe()
    : buildF3Recipe({ num: 1n, den: 25n }, { num: 1n, den: 100n });
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const asBuffer = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);
const hasSubstring = (haystack: Uint8Array, needle: Uint8Array): boolean =>
  needle.length > 0 && asBuffer(haystack).includes(asBuffer(needle));

/** Every file and text artifact of a Ghost_Stream_Output, as bytes, plus its report and recipe JSON. */
function outputArtifacts(out: GhostStreamOutput, recipe: TimelineRecipe, donor: DonorTemplate): Array<[string, Uint8Array]> {
  const report = verifyProvenance(out, recipe, donor);
  const artifacts: Array<[string, Uint8Array]> = [
    ['init.mp4', out.initSegment],
    ['index.m3u8', utf8(out.playlistText)],
    ['provenance-report.json', utf8(renderReportJson(report))],
    ['recipe.json', utf8(canonicalRecipeJson(recipe))],
  ];
  out.mediaSegments.forEach((s, i) => {
    if (s !== null) artifacts.push([out.segmentFileNames[i]!, s]);
  });
  return artifacts;
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && asBuffer(a).equals(asBuffer(b));
}

function assertSameOutput(a: GhostStreamOutput, b: GhostStreamOutput): void {
  expect(a.playlistText).toBe(b.playlistText);
  expect(sameBytes(a.initSegment, b.initSegment)).toBe(true);
  expect(a.mediaSegments.length).toBe(b.mediaSegments.length);
  a.mediaSegments.forEach((s, i) => expect(sameBytes(s, b.mediaSegments[i] ?? null)).toBe(true));
}

// ---------------------------------------------------------------------------------------------
// Reference fixtures (neutral content), built once per timing structure
// ---------------------------------------------------------------------------------------------

interface Reference {
  recipeJson: string;
  output: GhostStreamOutput;
}

function buildReference(kind: Kind): Reference {
  const recipe = extractFrom(buildCustomer(kind, NEUTRAL));
  return { recipeJson: canonicalRecipeJson(recipe), output: graft(recipe, kind) };
}

const REFERENCES: Record<Kind, Reference> = { F1: buildReference('F1'), F3: buildReference('F3') };

// ---------------------------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------------------------

/** Checks every P2 clause for one customer fixture and returns what later clauses need. */
function checkFixture(kind: Kind, fixture: CustomerFixture): { recipe: TimelineRecipe; output: GhostStreamOutput } {
  const donor = DONORS[kind];
  const recipe = extractFrom(fixture);

  // 25.1 / 5.2: the recipe depends on the timing structure only.
  const json = canonicalRecipeJson(recipe);
  expect(json).toBe(REFERENCES[kind].recipeJson);
  expect(json).toBe(canonicalRecipeJson(presetRecipe(kind)));

  const output = graft(recipe, kind);

  // 25.2 / 6.4 / 7.1: every output mdat payload hashes to the manifest value.
  const entry = manifest.donors[DONOR_ID[kind]]!;
  const init = must(parseInitSegment(output.initSegment), 'parseInitSegment(output)');
  expect(output.mediaSegments.length).toBe(entry.segments.length);
  output.mediaSegments.forEach((bytes, i) => {
    expect(bytes).not.toBeNull();
    const parsed = must(parseMediaSegment(bytes!, init), `parseMediaSegment(output[${i}])`);
    const payloads = extractMdatPayloads(parsed, bytes!);
    expect(payloads.length).toBe(1);
    expect(sha256Hex(payloads[0]!)).toBe(entry.segments[i]!.mdatSha256);
  });

  // 14.1 - 14.5 / 14.7: Media Provenance Report passes, and is deterministic.
  const report = verifyProvenance(output, recipe, donor);
  expect(report.failures).toEqual([]);
  expect(report.overall).toBe('pass');
  expect(renderReportJson(verifyProvenance(output, recipe, donor))).toBe(renderReportJson(report));

  return { recipe, output };
}

describe('Feature: ghost-stream, Property 2 - media provenance and privacy invariance', () => {
  it('private content never reaches the recipe, the output or the provenance report (100+ runs)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Kind>('F1', 'F3'),
        privateContentArb,
        privateContentArb,
        (kind, contentA, contentB) => {
          const a = buildCustomer(kind, contentA);
          const b = buildCustomer(kind, contentB);
          const ra = checkFixture(kind, a);
          const rb = checkFixture(kind, b);

          // 25.1 / 7.7: same timing structure -> identical recipe and byte-identical output.
          expect(canonicalRecipeJson(ra.recipe)).toBe(canonicalRecipeJson(rb.recipe));
          assertSameOutput(ra.output, rb.output);
          assertSameOutput(ra.output, REFERENCES[kind].output);

          // 25.3 / 6.1 / 6.7 / 14.3: none of the injected strings occurs in any output artifact.
          const donor = DONORS[kind];
          const artifacts = [
            ...outputArtifacts(ra.output, ra.recipe, donor),
            ...outputArtifacts(rb.output, rb.recipe, donor),
          ];
          for (const secret of [...a.secrets, ...b.secrets]) {
            for (const [name, bytes] of artifacts) {
              if (hasSubstring(bytes, secret)) {
                throw new Error(`private bytes ${JSON.stringify(Buffer.from(secret).toString('latin1'))} found in ${name}`);
              }
            }
          }
        },
      ),
      fcParams(NUM_RUNS),
    );
  });

  it('is not vacuous: the injected strings are in the customer files, and provenance rejects those files', () => {
    fc.assert(
      fc.property(fc.constantFrom<Kind>('F1', 'F3'), privateContentArb, (kind, content) => {
        const fixture = buildCustomer(kind, content);
        const customerFiles: Uint8Array[] = [utf8(fixture.playlistText), fixture.initBytes, ...fixture.segmentBytes];
        // Every secret appears in at least one customer file.
        for (const secret of fixture.secrets) {
          expect(customerFiles.some((f) => hasSubstring(f, secret))).toBe(true);
        }
        // The customer files themselves are not a provenance-clean output.
        const recipe = extractFrom(fixture);
        const report = verifyProvenance(
          { playlistText: fixture.playlistText, initSegment: fixture.initBytes, mediaSegments: fixture.segmentBytes },
          recipe,
          DONORS[kind],
        );
        expect(report.overall).toBe('fail');
      }),
      fcParams(NUM_RUNS),
    );
  });

  it('reports the fast-check seed and the shrunk counterexample when a property fails (25.6)', () => {
    let message = '';
    try {
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 1000 }), (n) => n < 5),
        { numRuns: NUM_RUNS, verbose: fc.VerbosityLevel.Verbose, seed: 424242 },
      );
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('seed: 424242');
    expect(message).toMatch(/Counterexample: \[5\]/);
  });
});

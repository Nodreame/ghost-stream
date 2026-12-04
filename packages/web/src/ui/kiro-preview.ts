/**
 * In-memory preview of the three recipient MCP tools (task 22.4; Requirements 31.8, 23.1 to 23.6).
 *
 * `packages/mcp-server` answers `inspect_public_recipe`, `graft_from_recipe` and `verify_sanitization`
 * over stdio from files on disk. This module calls the same `@ghost-stream/core` functions on a public
 * preset recipe and an already-loaded public donor, and shapes the result like the tool responses. It is
 * pure: no file system, no network, no clock, and no media bytes in the result (file names, sizes and
 * SHA-256 values only). The same inputs give the same JSON text.
 *
 * Privacy boundary (Architecture Invariant 1): the inputs are a public `TimelineRecipe` and a public
 * `DonorTemplate`. Nothing here sees customer media.
 */
import {
  GHOST_INIT_FILE,
  GHOST_PLAYLIST_FILE,
  MEDIA_PROVENANCE_REPORT_TITLE,
  encodeRecipe,
  graftGhostStream,
  isTypedError,
  normalizeRecipe,
  publicTimingDisclosure,
  sha256Hex,
  verifyProvenance,
} from '@ghost-stream/core';
import type { DonorTemplate, Rational, TimelineRecipe } from '@ghost-stream/core';
import { mdatPayloadSha256 } from './mdat-sha';

export const KIRO_TOOLS = ['inspect_public_recipe', 'verify_sanitization', 'graft_from_recipe'] as const;
export type KiroToolName = (typeof KIRO_TOOLS)[number];

/** Arrays longer than this are cut with an ellipsis entry in the preview. */
export const PREVIEW_MAX_ITEMS = 4;

export interface KiroPreview {
  readonly tool: KiroToolName;
  /** The call a Kiro agent would send, one line. */
  readonly request: string;
  /** Pretty JSON of the tool response, long arrays collapsed. Deterministic. */
  readonly json: string;
  /** `pass`, `fail`, or `null` for tools without a verdict. */
  readonly overall: 'pass' | 'fail' | null;
  /** The tool failed before it could answer. */
  readonly error: string | null;
}

const rationalText = (r: Rational): string => `${r.num.toString()}/${r.den.toString()}`;
const encoder = new TextEncoder();

/** Collapses arrays above `max` items to the first `max` and a `"… N more"` entry. BigInt becomes text. */
export function collapseForPreview(value: unknown, max: number = PREVIEW_MAX_ITEMS): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    const head = value.slice(0, max).map((v) => collapseForPreview(v, max));
    return value.length > max ? [...head, `… ${value.length - max} more`] : head;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = collapseForPreview(v, max);
    return out;
  }
  return value;
}

const toJson = (value: unknown): string => JSON.stringify(collapseForPreview(value), null, 2);

function requestLine(tool: KiroToolName, recipe: TimelineRecipe): string {
  const encoded = encodeRecipe(recipe);
  const hash = encoded.kind === 'preset' ? encoded.code : '<self-contained recipe hash>';
  if (tool === 'verify_sanitization') return `${tool}({ "pack_path": "<received Repro Pack>.zip" })`;
  return `${tool}({ "hash": "${hash}" })`;
}

function recipeView(recipe: TimelineRecipe): Record<string, unknown> {
  return {
    schemaVersion: recipe.schemaVersion,
    recipeVersion: recipe.recipeVersion,
    faultExperiment: recipe.faultExperiment,
    donorId: recipe.donorId,
    baseShift: rationalText(recipe.baseShift),
    tracks: recipe.tracks.map((t) => ({
      trackId: t.trackId,
      timescale: t.timescale,
      tickBoundaries: t.tickBoundaries.map((b) => b.toString()),
    })),
    segments: recipe.segments.map((s) => ({
      extinf: rationalText(s.extinf),
      sampleDurationTotal: s.sampleDurationTotal.toString(),
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
    ...(recipe.f3 !== undefined ? { f3: { offset: rationalText(recipe.f3.offset), drift: rationalText(recipe.f3.drift) } } : {}),
  };
}

const failure = (tool: KiroToolName, recipe: TimelineRecipe, message: string): KiroPreview => ({
  tool,
  request: requestLine(tool, recipe),
  json: toJson({ tool, error: message }),
  overall: null,
  error: message,
});

/** What `inspect_public_recipe` returns: the normalized recipe, the fault ID and the timing disclosure. */
function inspect(recipe: TimelineRecipe): KiroPreview {
  const tool = 'inspect_public_recipe';
  const normalized = normalizeRecipe(recipe);
  if (isTypedError(normalized)) return failure(tool, recipe, `The recipe failed validation at ${normalized.field}.`);
  const disclosure = publicTimingDisclosure(normalized);
  return {
    tool,
    request: requestLine(tool, recipe),
    overall: null,
    error: null,
    json: toJson({
      tool,
      source: 'in-memory preset recipe',
      faultExperiment: normalized.faultExperiment,
      recipe: recipeView(normalized),
      publicTimingDisclosure: {
        schemaVersion: disclosure.schemaVersion,
        items: disclosure.items.map((i) => ({ field: i.field, value: i.value })),
      },
      counts: {
        tracks: normalized.tracks.length,
        segments: normalized.segments.length,
        disclosureItems: disclosure.items.length,
      },
    }),
  };
}

/** What `graft_from_recipe` returns: the output file list with sizes and SHA-256 values, never the bytes. */
function graft(recipe: TimelineRecipe, donor: DonorTemplate): KiroPreview {
  const tool = 'graft_from_recipe';
  const out = graftGhostStream(recipe, donor);
  if (isTypedError(out)) return failure(tool, recipe, `The grafter refused the recipe (${out.kind}).`);
  const files: Array<Record<string, unknown>> = [
    { path: GHOST_PLAYLIST_FILE, role: 'playlist', bytes: encoder.encode(out.playlistText).length, sha256: sha256Hex(encoder.encode(out.playlistText)) },
    { path: GHOST_INIT_FILE, role: 'init', bytes: out.initSegment.length, sha256: sha256Hex(out.initSegment) },
  ];
  let allMdatMatch = true;
  let omitted = 0;
  out.mediaSegments.forEach((bytes, i) => {
    const path = out.segmentFileNames[i] ?? `s${i + 1}.m4s`;
    if (bytes === null) {
      omitted += 1;
      files.push({ path, role: 'segment', omitted: true });
      return;
    }
    const mdat = mdatPayloadSha256(bytes);
    const expected = donor.integrity.segments[i]?.mdatSha256;
    const matches = mdat !== null && expected !== undefined && mdat === expected;
    if (!matches) allMdatMatch = false;
    files.push({
      path,
      role: 'segment',
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
      ...(mdat !== null ? { mdatSha256: mdat } : {}),
      ...(expected !== undefined ? { expectedMdatSha256: expected } : {}),
      mdatMatchesDonorManifest: matches,
    });
  });
  const present = files.filter((f) => f['omitted'] !== true);
  return {
    tool,
    request: requestLine(tool, recipe),
    overall: null,
    error: null,
    json: toJson({
      tool,
      source: 'in-memory preset recipe',
      faultExperiment: recipe.faultExperiment,
      donorId: out.donorId,
      files,
      counts: {
        fileCount: present.length,
        totalBytes: present.reduce((sum, f) => sum + (typeof f['bytes'] === 'number' ? f['bytes'] : 0), 0),
        segmentCount: out.mediaSegments.length,
        omittedSegmentCount: omitted,
      },
      allMdatMatchDonorManifest: allMdatMatch,
      baseShift: { seconds: rationalText(out.baseShift.seconds) },
    }),
  };
}

/**
 * What `verify_sanitization` returns, here for the freshly grafted broken output instead of a received
 * pack: the Media Provenance Report summary with the overall verdict, the checks and the fixed statement
 * that it is not a cryptographic proof against timing side channels.
 */
function verify(recipe: TimelineRecipe, donor: DonorTemplate): KiroPreview {
  const tool = 'verify_sanitization';
  const out = graftGhostStream(recipe, donor);
  if (isTypedError(out)) return failure(tool, recipe, `The grafter refused the recipe (${out.kind}).`);
  const report = verifyProvenance(out, recipe, donor);
  return {
    tool,
    request: requestLine(tool, recipe),
    overall: report.overall,
    error: null,
    json: toJson({
      tool,
      title: MEDIA_PROVENANCE_REPORT_TITLE,
      source: 'in-memory broken ghost output (no pack file)',
      overall: report.overall,
      faultExperiment: recipe.faultExperiment,
      donorId: recipe.donorId,
      checkCount: report.checks.length,
      failedCount: report.failures.length,
      checks: report.checks.map((c) => ({ file: c.file, check: c.check, pass: c.pass })),
      baseShift: { seconds: rationalText(report.baseShift.seconds), perTrackTicks: { ...report.baseShift.perTrackTicks } },
      statement: report.statement,
    }),
  };
}

/** The preview of `tool` for a public recipe and its public donor. Never throws for an expected failure. */
export function buildKiroToolPreview(tool: KiroToolName, recipe: TimelineRecipe, donor: DonorTemplate): KiroPreview {
  switch (tool) {
    case 'inspect_public_recipe':
      return inspect(recipe);
    case 'graft_from_recipe':
      return graft(recipe, donor);
    case 'verify_sanitization':
      return verify(recipe, donor);
  }
}

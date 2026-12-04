/**
 * Public API surface gate (task 13.3; Requirements 30.3, 30.6).
 * Asserts the names the web and MCP packages rely on are exported from `src/index.ts`, and that
 * test-only helpers are not.
 */
import { describe, expect, it } from 'vitest';
import * as api from '../src/index.js';

const FUNCTIONS = [
  // errors / utils / hash
  'isTypedError', 'isErrorOfKind', 'toHex', 'fromHex', 'toBase64', 'fromBase64', 'toBase64Url',
  'fromBase64Url', 'sha256', 'sha256Hex',
  // arithmetic
  'reduce', 'fromTicks', 'toTimescale', 'quantizeHalfUp', 'computeCommonOriginAndBaseShift',
  // ISO-BMFF
  'parseInitSegment', 'parseMediaSegment', 'serializeInitSegment', 'serializeMediaSegment',
  'extractMdatPayloads', 'stripPrivateBoxes', 'isParseError',
  // HLS
  'parsePlaylist', 'generatePlaylist', 'formatExtinfDecimal',
  // recipe
  'normalizeRecipe', 'canonicalRecipeJson', 'publicTimingDisclosure',
  // donor / graft
  'loadDonorTemplate', 'graftGhostStream', 'ghostSegmentFileName',
  // presets
  'findBuiltInPreset', 'buildF1Recipe', 'buildF2Recipe', 'buildF2CounterExampleRecipe',
  'buildF3Recipe', 'buildF4Recipe', 'buildF4PresetRecipe', 'buildF5AbsorbedJumpRecipe',
  'buildF5BoundaryRecipe',
  // patch / provenance
  'applyCandidatePatch', 'verifyProvenance', 'renderReportJson',
  // hash codec / pack / launcher / issue
  'encodeRecipe', 'decodeHash', 'isWithinHashBudget', 'buildPack', 'extractPack',
  'generateLauncher', 'decodeLauncherSegments', 'renderIssueMarkdown',
  // sender-only (customer parsing)
  'extractRecipe', 'buildParsedCustomerStream',
] as const;

describe('@ghost-stream/core public API', () => {
  it('keeps the version constant', () => {
    expect(api.CORE_VERSION).toBe('0.1.0');
  });

  it.each(FUNCTIONS)('exports function %s', (name) => {
    expect(typeof (api as Record<string, unknown>)[name]).toBe('function');
  });

  it('exports the built-in preset list', () => {
    expect(Array.isArray(api.builtInPresets)).toBe(true);
    expect(api.builtInPresets.length).toBeGreaterThan(0);
  });

  it('does not export test-only helpers', () => {
    const names = Object.keys(api);
    for (const forbidden of ['loadDonorFixtures', 'getDonorFixture', 'getSampleFixture', 'DONOR_ASSETS_DIR']) {
      expect(names).not.toContain(forbidden);
    }
  });

  it('builds, normalizes and encodes the F1 recipe', () => {
    const recipe = api.normalizeRecipe(api.buildF1Recipe());
    expect(api.isTypedError(recipe)).toBe(false);
    if (api.isTypedError(recipe)) return;
    const encoded = api.encodeRecipe(recipe);
    // EncodeResult itself has a `kind` discriminant; a RecipeError would be kind 'RecipeError'.
    expect('kind' in encoded && encoded.kind).toBe('preset');
  });
});

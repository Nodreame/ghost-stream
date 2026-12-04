import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { graftGhostStream } from '../../src/graft.js';
import * as presets from '../../src/presets/index.js';
import { builtInPresets, findBuiltInPreset } from '../../src/presets/index.js';
import { canonicalRecipeJson, normalizeRecipe } from '../../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

describe('presets barrel', () => {
  it('exports every F1-F5 builder and analysis', () => {
    for (const name of [
      'buildF1Recipe', 'analyzeF1Hole', 'buildF2Recipe', 'buildF2CounterExampleRecipe', 'buildF3Recipe',
      'analyzeAvDelta', 'F3_EVIDENCE_LAYER', 'buildF4Recipe', 'buildF4PresetRecipe', 'analyzeBounds',
      'buildF5AbsorbedJumpRecipe', 'buildF5BoundaryRecipe', 'builtInPresets',
    ]) {
      expect(presets, name).toHaveProperty(name);
    }
  });
});

describe('builtInPresets', () => {
  it('has unique stable ids and a version equal to the recipe version', () => {
    const ids = builtInPresets.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      'f1-tfdt-jump', 'f2-phantom-gap', 'f2-missing-segment', 'f3-av-offset-drift',
      'f4-extinf-divergence', 'f5-absorbed-jump', 'f5-boundary-jump',
    ]);
    for (const p of builtInPresets) {
      expect(p.build().recipeVersion).toBe(p.version);
      expect(findBuiltInPreset(p.id)).toBe(p);
    }
    expect(findBuiltInPreset('nope')).toBeUndefined();
  });

  it('each factory returns a fresh, already-normalized, deterministic recipe that grafts on its donor', () => {
    for (const p of builtInPresets) {
      const a = p.build();
      const b = p.build();
      expect(a).not.toBe(b);
      expect(normalizeRecipe(a)).toEqual(a);
      expect(canonicalRecipeJson(a)).toBe(canonicalRecipeJson(b));
      expect(a.faultExperiment).toBe(p.faultExperiment);
      expect(a.donorId).toBe(p.donorId);

      const asset = getDonorFixture(p.donorId);
      const donor = loadDonorTemplate(manifest, p.donorId, asset.initBytes, asset.segments);
      if (isTypedError(donor)) throw new Error(`donor failed: ${JSON.stringify(donor)}`);
      expect(isTypedError(graftGhostStream(a, donor)), p.id).toBe(false);
    }
  });
});

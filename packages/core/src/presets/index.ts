/**
 * Presets barrel (Requirements 8.1, 9.1, 9.4, 10.1, 11.1, 12.1, 12.2, 15.1).
 *
 * Re-exports every F1-F5 builder and structural analysis, and lists the built-in presets the
 * Hash_Codec (task 11.1) uses to turn a recipe that equals a preset into a short code and back.
 */
import type { FaultExperimentId, TimelineRecipe } from '../recipe/index.js';
import { buildF1Recipe } from './f1.js';
import { buildF2CounterExampleRecipe, buildF2Recipe } from './f2.js';
import { buildF3Recipe } from './f3.js';
import { buildF4PresetRecipe } from './f4.js';
import { buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe } from './f5.js';

export * from './f1.js';
export * from './f2.js';
export * from './f3.js';
export * from './f4.js';
export * from './f5.js';

/** One built-in preset: a stable identity plus a factory for its exact recipe. */
export interface BuiltInPreset {
  /** Stable, URL-safe identifier. Never reused for a different recipe. This is what a short code names. */
  readonly id: string;
  /** Human-readable name for the Workbench. */
  readonly name: string;
  /**
   * Preset version, equal to the built recipe's `recipeVersion`. A recipe change that is not
   * byte-identical to the old one must bump this, so an old short code never decodes to a new recipe silently.
   */
  readonly version: string;
  readonly faultExperiment: FaultExperimentId;
  readonly donorId: string;
  /**
   * Build the preset recipe. Pure and deterministic: every call returns a fresh recipe that is
   * already in `normalizeRecipe` form, so `canonicalRecipeJson` of two calls is byte-identical.
   */
  readonly build: () => TimelineRecipe;
}

/** Target segment (0-based, segment 2 of 4) of the built-in F2 presets. */
export const F2_PRESET_TARGET_SEGMENT_INDEX = 1;
/** Built-in F3 preset: audio 100 ms late at segment 0 and 10 ms later per segment (needs no baseShift). */
export const F3_PRESET_OFFSET = { num: 1n, den: 10n } as const;
export const F3_PRESET_DRIFT = { num: 1n, den: 100n } as const;

/**
 * Built-in presets in a fixed order. The order and the `id` values are part of the short-code
 * contract: append new presets, never reorder or reuse an id.
 */
export const builtInPresets: readonly BuiltInPreset[] = [
  preset('f1-tfdt-jump', 'F1 TFDT clock jump', buildF1Recipe),
  preset('f2-phantom-gap', 'F2 phantom EXT-X-GAP', () => buildF2Recipe(F2_PRESET_TARGET_SEGMENT_INDEX)),
  preset('f2-missing-segment', 'F2 missing segment (counter-example)', () =>
    buildF2CounterExampleRecipe(F2_PRESET_TARGET_SEGMENT_INDEX),
  ),
  preset('f3-av-offset-drift', 'F3 A/V offset and drift', () =>
    buildF3Recipe({ ...F3_PRESET_OFFSET }, { ...F3_PRESET_DRIFT }),
  ),
  preset('f4-extinf-divergence', 'F4 EXTINF vs media duration', buildF4PresetRecipe),
  preset('f5-absorbed-jump', 'F5 absorbed +30.0 s jump', buildF5AbsorbedJumpRecipe),
  preset('f5-boundary-jump', 'F5 +2.00 s boundary jump', buildF5BoundaryRecipe),
];

function preset(id: string, name: string, build: () => TimelineRecipe): BuiltInPreset {
  const sample = build();
  return {
    id,
    name,
    version: sample.recipeVersion,
    faultExperiment: sample.faultExperiment,
    donorId: sample.donorId,
    build,
  };
}

/** The built-in preset with this `id`, or `undefined`. */
export function findBuiltInPreset(id: string): BuiltInPreset | undefined {
  return builtInPresets.find((p) => p.id === id);
}

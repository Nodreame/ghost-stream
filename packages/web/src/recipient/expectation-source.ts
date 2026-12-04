/**
 * Where the sealed expectation comes from (task 17.1; Requirements 22.1, 22.4).
 *
 * - ZIP entry: the Sender_Expectation stored in the pack. The producer returns the value that
 *   `extractPack` parsed. The producer closes over that one value and nothing else of the pack.
 * - Link entry: a link carries no Sender_Expectation. The expectation is the structural prediction
 *   that Core's analyses of the public recipe give. It is rebuilt here, at the reveal transition, from
 *   the recipe and its regrafted output only. It holds no sender observation.
 *
 * Neither producer runs before `reveal()` is called in `revealing`.
 */
import type { GhostStreamOutput, SenderExpectation, TimelineRecipe } from '@ghost-stream/core';
import { buildSenderExpectation } from '../comparator/build';
import type { ExpectationProducer } from './sealed';

export function packExpectationProducer(stored: SenderExpectation): ExpectationProducer {
  return () => stored;
}

export function recipePredictionProducer(recipe: TimelineRecipe, output: GhostStreamOutput): ExpectationProducer {
  return () => buildSenderExpectation(recipe.faultExperiment, { recipe, output });
}

/**
 * Public_Timing_Disclosure (Requirements 5.7, 14.8; task 6.2).
 *
 * `publicTimingDisclosure(recipe)` lists every timing value of the recipe, one item per value, so the
 * Workbench can show it and keep export disabled until the user confirms. It reads only recipe fields,
 * never the customer stream. Items are in a fixed order, so the same recipe always gives the same list.
 *
 * Values are strings: BigInt as decimal, rationals as `num/den` in lowest terms, booleans as
 * `true`/`false`. Fields are labelled by track ID, not by position, for example
 * `tracks[trackId=1].tickBoundaries[2]`.
 *
 * Pure TypeScript: no `node:*`, no DOM.
 */
import { reduceNonZero, type Rational } from '../timeline/rational.js';
import type { TimelineRecipe } from './index.js';

export interface PublicTimingDisclosureItem {
  readonly field: string;
  readonly value: string;
}

export interface PublicTimingDisclosure {
  readonly schemaVersion: 1;
  /** Every timing value that would leave the sender machine. */
  readonly items: PublicTimingDisclosureItem[];
}

function rationalText(r: Rational): string {
  const reduced = r.den === 0n ? r : reduceNonZero(r.num, r.den);
  return `${reduced.num.toString()}/${reduced.den.toString()}`;
}

/**
 * List every timing value in `recipe`: `baseShift` (seconds), each track's `timescale` and per-segment
 * `tickBoundaries`, each segment's `extinf`, `sampleDurationTotal`, `discontinuity` and `gap`, and for F3
 * the `f3.offset` and `f3.drift`.
 */
export function publicTimingDisclosure(recipe: TimelineRecipe): PublicTimingDisclosure {
  const items: PublicTimingDisclosureItem[] = [];
  const push = (field: string, value: string): void => {
    items.push({ field, value });
  };

  push('baseShift', rationalText(recipe.baseShift));

  for (const track of recipe.tracks) {
    const prefix = `tracks[trackId=${track.trackId}]`;
    push(`${prefix}.timescale`, String(track.timescale));
    track.tickBoundaries.forEach((tick, i) => {
      push(`${prefix}.tickBoundaries[${i}]`, tick.toString());
    });
  }

  recipe.segments.forEach((seg, i) => {
    push(`segments[${i}].extinf`, rationalText(seg.extinf));
    push(`segments[${i}].sampleDurationTotal`, seg.sampleDurationTotal.toString());
    push(`segments[${i}].discontinuity`, String(seg.discontinuity));
    push(`segments[${i}].gap`, String(seg.gap));
  });

  if (recipe.f3 !== undefined) {
    push('f3.offset', rationalText(recipe.f3.offset));
    push('f3.drift', rationalText(recipe.f3.drift));
  }

  return { schemaVersion: 1, items };
}

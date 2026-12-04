/**
 * What the recipient measured on each stream, and the measured difference between the two runs
 * (task 17.2; Requirements 22.3, 22.7, 21.4; Architecture Invariant 2).
 *
 * Pure: it reads Telemetry_Collector records of ONE player id and nothing else. A value exists only
 * when a record of the right Evidence_Layer exists, so an unmeasured layer stays `not-measured`
 * instead of becoming zero or "none". The wording of `describeMeasuredDifference` says "measured
 * difference between the broken and the patched run", and it says the patch removed a hole only when
 * the patched run measured no hole while the broken run measured one.
 *
 * This module runs after the reveal (it is imported by `reveal-compare.ts` and `reveal.tsx` only).
 */
import type { RuntimeVersion, TelemetryRecord } from '../telemetry/types';
export type LayerMeasurement = 'measured' | 'not-measured' | 'unavailable';
export type Range = readonly [start: number, end: number];
export interface SideMeasurement {
  readonly playerId: string;
  readonly runtimeVersion: RuntimeVersion;
  /** `player` layer: any `buffered`, `waiting`, media, or `hls.js` record of real playback. */
  readonly player: LayerMeasurement;
  /** `observable` layer: `requestVideoFrameCallback` frames. `unavailable` when the browser has none. */
  readonly observable: LayerMeasurement;
  /** Distinct buffered holes seen, in order of first sample. Meaningful only when `player` is measured. */
  readonly holes: readonly Range[];
  readonly bufferedSamples: number;
  readonly frames: number;
  /** Largest forward step between two consecutive presented frames. `null` with fewer than two frames. */
  readonly largestStep: { readonly from: number; readonly to: number } | null;
  readonly waitingEvents: number;
  readonly hlsEvents: number;
  readonly loaderErrors: number;
}
const sameRange = (a: Range, b: Range): boolean => a[0] === b[0] && a[1] === b[1];
export function measureSide(
  records: readonly TelemetryRecord[],
  playerId: string,
  runtimeVersion: RuntimeVersion,
): SideMeasurement {
  const own = records.filter((r) => r.playerId === playerId && r.runtimeVersion === runtimeVersion);
  const holes: Range[] = [];
  let bufferedSamples = 0;
  let waitingEvents = 0;
  let hlsEvents = 0;
  let loaderErrors = 0;
  let frames = 0;
  let largest: { from: number; to: number } | null = null;
  let previous: number | null = null;
  let layerUnavailable = false;
  let playerRecords = 0;
  for (const r of own) {
    if (r.layer === 'player' && r.kind !== 'stimulus') playerRecords++;
    switch (r.kind) {
      case 'buffered':
        bufferedSamples++;
        for (const hole of r.holes) if (!holes.some((h) => sameRange(h, hole))) holes.push(hole);
        break;
      case 'waiting':
        waitingEvents++;
        break;
      case 'hls-event':
        hlsEvents++;
        break;
      case 'loader-error':
        loaderErrors++;
        break;
      case 'layer-status':
        layerUnavailable = true;
        break;
      case 'rvfc':
        frames++;
        if (previous !== null && (largest === null || r.mediaTime - previous > largest.to - largest.from)) {
          largest = { from: previous, to: r.mediaTime };
        }
        previous = r.mediaTime;
        break;
      default:
        break;
    }
  }
  return {
    playerId,
    runtimeVersion,
    player: playerRecords > 0 ? 'measured' : 'not-measured',
    observable: frames > 0 ? 'measured' : layerUnavailable ? 'unavailable' : 'not-measured',
    holes,
    bufferedSamples,
    frames,
    largestStep: frames >= 2 ? largest : null,
    waitingEvents,
    hlsEvents,
    loaderErrors,
  };
}
const sec = (n: number): string => n.toFixed(3);
export const rangeText = (r: Range): string => `[${sec(r[0])}, ${sec(r[1])})`;
export const holesSummary = (m: SideMeasurement): string => {
  if (m.player !== 'measured') return 'not measured';
  return m.holes.length === 0 ? 'no buffered hole' : `${m.holes.length} buffered hole${m.holes.length === 1 ? '' : 's'}: ${m.holes.map(rangeText).join(', ')}`;
};
export const stepSummary = (m: SideMeasurement): string => {
  if (m.observable === 'unavailable') return 'not measured (requestVideoFrameCallback unavailable)';
  if (m.observable !== 'measured' || m.largestStep === null) return 'not measured';
  return `${sec(m.largestStep.from)} -> ${sec(m.largestStep.to)} (step ${sec(m.largestStep.to - m.largestStep.from)} s)`;
};
export type DifferenceKind =
  /** The broken run measured a buffered hole and the patched run measured none. */
  | 'hole-absent-with-patch'
  /** Both runs measured at least one buffered hole. */
  | 'hole-in-both'
  /** Only the patched run measured a buffered hole. */
  | 'hole-only-with-patch'
  /** Both runs measured and neither showed a buffered hole. */
  | 'no-hole-in-either'
  /** At least one run has no `player` records, so the buffered holes cannot be compared. */
  | 'not-comparable'
  /** There is no patched run (no Candidate_Patch applies). */
  | 'no-patched-run';
export interface MeasuredDifference {
  readonly kind: DifferenceKind;
  /** One sentence about buffered holes (player layer). */
  readonly holes: string;
  /** One sentence about the presented mediaTime step (observable layer). */
  readonly step: string;
}
export function describeMeasuredDifference(
  broken: SideMeasurement,
  patched: SideMeasurement | null,
): MeasuredDifference {
  if (patched === null) {
    return {
      kind: 'no-patched-run',
      holes: 'No patched run: no Candidate_Patch applies, so there is no measured difference to show.',
      step: 'No patched run.',
    };
  }
  const rv = `hls.js ${broken.runtimeVersion}`;
  let kind: DifferenceKind;
  let holes: string;
  if (broken.player !== 'measured' || patched.player !== 'measured') {
    kind = 'not-comparable';
    const missing = [broken.player !== 'measured' ? 'broken' : null, patched.player !== 'measured' ? 'patched' : null]
      .filter((x): x is string => x !== null)
      .join(' and ');
    holes = `Buffered holes were not measured on the ${missing} run, so no difference is claimed.`;
  } else if (broken.holes.length > 0 && patched.holes.length === 0) {
    kind = 'hole-absent-with-patch';
    holes = `Measured difference between the broken and the patched run (${rv}): the broken run measured ${holesSummary(broken)}; the patched run measured no buffered hole.`;
  } else if (broken.holes.length > 0) {
    kind = 'hole-in-both';
    holes = `Measured difference between the broken and the patched run (${rv}): both runs measured buffered holes (broken: ${holesSummary(broken)}; patched: ${holesSummary(patched)}). The patch did not remove the hole in this run.`;
  } else if (patched.holes.length > 0) {
    kind = 'hole-only-with-patch';
    holes = `Measured difference between the broken and the patched run (${rv}): only the patched run measured buffered holes (${holesSummary(patched)}).`;
  } else {
    kind = 'no-hole-in-either';
    holes = `Neither run measured a buffered hole (${rv}), so there is no measured difference in buffered holes.`;
  }
  const step =
    broken.observable === 'measured' && patched.observable === 'measured'
      ? `Largest presented mediaTime step: broken ${stepSummary(broken)}; patched ${stepSummary(patched)}.`
      : `Presented mediaTime step: broken ${stepSummary(broken)}; patched ${stepSummary(patched)}.`;
  return { kind, holes, step };
}

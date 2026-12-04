/**
 * Reveal and comparison (task 17.2; Requirements 22.4, 22.5, 22.6, 22.7, 21.5; Architecture
 * Invariant 2).
 *
 * `createRevealHandler` is the machine's `onReplayFinished` hook. It runs only after the machine has
 * entered `revealing` and unsealed the expectation, so the Comparator is reached only after both
 * replays finished. This is the only recipient module that imports the Comparator and the one place
 * the expectation and the recipient's own telemetry meet.
 *
 * What is compared, precisely:
 *  - The Sender_Expectation describes the BROKEN stream (the fault the sender grafted). The verdict
 *    (`broken`) is `compare(expectation, records of recipient-broken, { runtimeVersion })`, where
 *    the runtime is the one selected when the replay started.
 *  - The patched stream is NOT held to the expectation, because the Candidate_Patch is meant to change
 *    behavior and its structure differs. Its records are compared with the broken records instead
 *    (`measured` and `describeMeasuredDifference`). The expectation is also run against the patched
 *    run once (`patchedAgainstSameExpectation`) so the panel can show the measured effect of the
 *    patch on each expected item. A divergence there is not a failure.
 *  - Structural facts come from Core's analyses of the received outputs (`measureAllStructural`),
 *    recorded through `recordStructural` under each stream's own player id. Player and observable
 *    facts come from the real sessions only. A layer without records stays `not-measured`.
 */
import type { ParsedSenderExpectation, ComparisonResult } from '../comparator';
import { compare, measureAllStructural, parseSenderExpectation } from '../comparator';
import type { TelemetryCollector } from '../telemetry';
import type { PlayerContext, RuntimeVersion } from '../telemetry/types';
import { DEFAULT_RUNTIME } from '../ui/store';
import type { RevealedContext } from './machine';
import { RECIPIENT_BROKEN_PLAYER_ID, RECIPIENT_PATCHED_PLAYER_ID } from './ids';
import type { ReplayReport, ReplayReportHolder } from './replay-report';
import { describeMeasuredDifference, measureSide } from './reveal-measure';
import type { MeasuredDifference, SideMeasurement } from './reveal-measure';
import type { RecipientStreams } from './types';
/** What the machine stores as `comparison` (opaque to the machine and to the replaying-phase UI). */
export interface RecipientComparison {
  /** The parsed expectation, by layer, for display. */
  readonly expectation: ParsedSenderExpectation;
  /** The runtime of the replay. */
  readonly runtimeVersion: RuntimeVersion;
  /** The verdict: the expectation against the broken stream. */
  readonly broken: ComparisonResult;
  /** The same expectation against the patched run. `null` when no patched stream was played. */
  readonly patchedAgainstSameExpectation: ComparisonResult | null;
  readonly measured: { readonly broken: SideMeasurement; readonly patched: SideMeasurement | null };
  readonly difference: MeasuredDifference;
  /** How each side ended and whether Media Source Extensions existed. */
  readonly replay: ReplayReport;
}
export type RevealHandlerContext = RevealedContext & { readonly collector: TelemetryCollector };
const isRecipientComparison = (value: unknown): value is RecipientComparison =>
  typeof value === 'object' && value !== null && 'broken' in value && 'measured' in value && 'expectation' in value;
/** Narrow the machine's opaque `comparison` to this module's result, or `null`. */
export function asRecipientComparison(value: unknown): RecipientComparison | null {
  return isRecipientComparison(value) ? value : null;
}
function recordStructural(collector: TelemetryCollector, ctx: PlayerContext, output: RecipientStreams['brokenOutput']): void {
  for (const m of measureAllStructural(output)) collector.recordStructural(ctx, m.analysis, m.summary);
}
export function createRevealHandler(report: ReplayReportHolder): (context: RevealHandlerContext) => void {
  return (context) => {
    const parsed = parseSenderExpectation(context.expectation);
    if (parsed.kind === 'invalid') {
      context.fail({
        kind: 'RecipientLoadFailure',
        message: `The sender expectation is not valid (${parsed.field}).`,
      });
      return;
    }
    const { collector, streams } = context;
    const replay = report.get();
    const runtimeVersion = replay.runtimeVersion ?? DEFAULT_RUNTIME;
    // Structural layer: Core's analyses of the received outputs, under each stream's own player id.
    recordStructural(collector, { runtimeVersion, playerId: RECIPIENT_BROKEN_PLAYER_ID }, streams.brokenOutput);
    if (streams.patchedOutput !== null) {
      recordStructural(collector, { runtimeVersion, playerId: RECIPIENT_PATCHED_PLAYER_ID }, streams.patchedOutput);
    }
    const records = collector.records;
    const brokenResult = compare(parsed.value, records, { runtimeVersion, playerId: RECIPIENT_BROKEN_PLAYER_ID });
    const patchedResult =
      streams.patchedOutput === null
        ? null
        : compare(parsed.value, records, { runtimeVersion, playerId: RECIPIENT_PATCHED_PLAYER_ID });
    const measuredBroken = measureSide(records, RECIPIENT_BROKEN_PLAYER_ID, runtimeVersion);
    const measuredPatched =
      streams.patchedOutput === null ? null : measureSide(records, RECIPIENT_PATCHED_PLAYER_ID, runtimeVersion);
    const result: RecipientComparison = {
      expectation: parsed.value,
      runtimeVersion,
      broken: brokenResult,
      patchedAgainstSameExpectation: patchedResult,
      measured: { broken: measuredBroken, patched: measuredPatched },
      difference: describeMeasuredDifference(measuredBroken, measuredPatched),
      replay,
    };
    context.complete(result);
  };
}

/**
 * Recipient blind replay (task 17.1; Requirements 22.1, 22.2, 15.6, 16.6).
 *
 * Open from a URL hash or a ZIP, regraft the Ghost_Stream_Output locally, verify it with the Media
 * Provenance Report, and hold the Sender_Expectation sealed until both replays finish. See README.md.
 */
export { RecipientView, entryDetail } from './view';
export type { RecipientViewProps, RevealPanelProps } from './view';
export { useBlindReplay } from './use-blind-replay';
export type { BlindReplayHandle, RecipientOptions } from './use-blind-replay';
export {
  BLIND_REPLAY_TRANSITIONS,
  INITIAL_VIEW,
  canTransition,
  createBlindReplayMachine,
  reduceBlindReplay,
} from './machine';
export type {
  BeginReplayResult,
  BlindReplayDeps,
  BlindReplayEvent,
  BlindReplayMachine,
  IllegalTransition,
  MachineView,
  ReduceResult,
  RevealedContext,
} from './machine';
export { createReplayDriver, DEFAULT_REPLAY_TIMEOUT_MS } from './replay-driver';
export type { ReplayDriverOptions } from './replay-driver';
export { MSE_UNSUPPORTED_REPLAY_MESSAGE, createReplayReport } from './replay-report';
export type { ReplayReport, ReplayReportHolder, SideReport, SideReason } from './replay-report';
export { createRecipientWiring } from './wiring';
export type { RecipientWiring } from './wiring';
export { RevealPanel } from './reveal';
export { createRevealHandler, asRecipientComparison } from './reveal-compare';
export type { RecipientComparison } from './reveal-compare';
export { describeMeasuredDifference, measureSide } from './reveal-measure';
export type { MeasuredDifference, SideMeasurement } from './reveal-measure';
export { createSealedExpectation } from './sealed';
export type { ExpectationProducer, SealedExpectation } from './sealed';
export { loadRecipientEntry } from './entry';
export type { LoadDeps, LoadOutcome } from './entry';
export { describeRecipientError } from './describe-error';
export { summarizeProvenance } from './provenance';
export { RecipientStepper, stepStatus } from './stepper';
export { ProvenancePanel } from './provenance-panel';
export { ReplayLanes, ReplayVideos } from './lanes';
export {
  RECIPIENT_BROKEN_PLAYER_ID,
  RECIPIENT_PATCHED_PLAYER_ID,
  RECIPIENT_BROKEN_DIR,
  RECIPIENT_PATCHED_DIR,
  SEALED_NOTICE,
} from './ids';
export { BLIND_REPLAY_STEPS, REPLAY_SIDES } from './types';
export type * from './types';

/**
 * Live experiment views of F2, F4 and F5 (task 16.6).
 *
 * Importing this module registers nothing. `registerAllExperimentViews()` does, explicitly, and
 * returns a function that removes the registrations again. The app shell calls it on mount.
 */
import { registerExperimentView } from '../views';
import { F2View } from './f2-view';
import { F4View } from './f4-view';
import { F5View } from './f5-view';

/** Registers the F2, F4 and F5 views. Idempotent. Returns a function that unregisters them. */
export function registerAllExperimentViews(): () => void {
  const removers = [
    registerExperimentView('F2', F2View),
    registerExperimentView('F4', F4View),
    registerExperimentView('F5', F5View),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}

export { F2View } from './f2-view';
export { F4View, COLD_REQUESTER, WARM_REQUESTER } from './f4-view';
export { F5View, f5PlayerId } from './f5-view';
export { deriveF4Target } from './f4-target';
export type { F4Target } from './f4-target';
export {
  HYPOTHESIS_CLAIM,
  HYPOTHESIS_LABEL,
  compareReadings,
  evaluateThresholdHypothesis,
  jumpOutcome,
  measureSeek,
  readPlayer,
  sameMediaTime,
  sameNumber,
} from './measure';
export type { Comparison, JumpOutcome, PlayerReadout, SeekMeasurement, ThresholdVerdict } from './measure';
export { DEFAULT_MAX_RUN_MS, createExperimentRunner, isTerminalPhase } from './runner';
export type {
  ExperimentRunnerOptions,
  Runner,
  RunnerError,
  Trial,
  TrialPhase,
  TrialSpec,
  TrialView,
} from './runner';
export { ExperimentRunnerProvider, useExperimentSessions } from './use-experiment-sessions';
export type { ExperimentSessions } from './use-experiment-sessions';
export { derivePhase, useRunControl } from './use-run-control';
export type { RunControl, RunPhase } from './use-run-control';

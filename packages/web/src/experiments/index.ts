/** Fault_Experiment catalog, model and status (task 16.5). */
export {
  EXPERIMENTS,
  FAULT_IDS,
  GHOST_PLAYER_ID,
  NO_SIGNATURE_LABEL,
  RUNTIME_ORDER,
  experimentPlayerIds,
  getExperiment,
  isFaultId,
} from './catalog';
export type {
  ExperimentCaseDescriptor,
  ExperimentDescriptor,
  ExperimentParams,
  FaultId,
  PatchKind,
} from './catalog';
export {
  buildExperimentModel,
  getExperimentModel,
  isExperimentModelError,
  predictF4Selection,
  ratText,
  selectSegmentAt,
  signedSecondsText,
  toPatchView,
} from './model';
export type {
  CaseModel,
  ExperimentModel,
  ExperimentModelError,
  ExperimentModelStage,
  F4Prediction,
  PatchLine,
  PatchView,
  StructuralFinding,
} from './model';
export {
  NONE_RECORDED_TEXT,
  NOT_MEASURED_TEXT,
  STRUCTURALLY_PRESENT_LABEL,
  UNAVAILABLE_TEXT,
  buildLedger,
  buildRuntimeRows,
  ledgerFor,
} from './status';
export type { LedgerRow, LedgerState, RuntimeMeasurement, RuntimeRow } from './status';
export { getExperimentView, registerExperimentView } from './views';
export type { ExperimentViewProps } from './views';

/** Live F2, F4 and F5 views (task 16.6). Nothing registers until `registerAllExperimentViews()` is called. */
export {
  COLD_REQUESTER,
  ExperimentRunnerProvider,
  F2View,
  F4View,
  F5View,
  WARM_REQUESTER,
  registerAllExperimentViews,
} from './views/index';
export type { ExperimentRunnerOptions } from './views/index';

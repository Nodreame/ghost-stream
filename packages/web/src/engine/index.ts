/** Instant_Comparison engine (task 16.3). */
export {
  createEngine,
  IDLE_ENGINE_VIEW,
  INPUTS_UNAVAILABLE_MESSAGE,
  MSE_UNSUPPORTED_MESSAGE,
  STREAMS_STAGING_MESSAGE,
} from './engine';
export { EngineProvider, useComparisonEngine, useEngineHandle, useEngineView } from './react';
export type { ComparisonEngineOptions, EngineHandle } from './react';
export {
  NOT_OBSERVED_NEUTRAL_LABEL,
  REPRODUCED_BOTH_LABEL,
  REPRODUCED_OBSERVABLE_LABEL,
  REPRODUCED_PLAYER_LABEL,
  describeRun,
  evidencePresence,
  f1StatusFor,
  latestMediaTime,
  signatureStatusFor,
  summarizeRun,
} from './evidence';
export type {
  EvidencePresence,
  F1Status,
  F1StatusOptions,
  FaultStatus,
  RightVariant,
  RunSummary,
  SignatureStatusOptions,
} from './evidence';
export type {
  CreateSession,
  Engine,
  EngineDeps,
  EngineError,
  EngineErrorKind,
  EngineInputs,
  EnginePhase,
  EngineStore,
  EngineView,
  LoadRuntime,
  SideId,
  SidePhase,
  SideView,
  StreamInput,
  StreamKind,
} from './types';

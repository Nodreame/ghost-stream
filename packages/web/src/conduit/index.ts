/** Timeline graft conduit (task 16.4). */
export { buildConduitModel, LANE_TITLES } from './model';
export type {
  BuildConduitOptions,
  ConduitModel,
  ConduitSegment,
  ExpectedItem,
  HoleItem,
  PatchDiffLike,
  PatchMarker,
  SampledItem,
} from './model';
export { customerStreamFromVfs } from './sample';
export type { SampleStructureError } from './sample';
export {
  DEFAULT_JUMP_THRESHOLD_S,
  DEFAULT_WINDOW_MS,
  NO_OBSERVATION_TEXT,
  buildLivePlayerModel,
  buildPresentedLane,
  detectMediaTimeJumps,
} from './presented';
export type {
  BufferedHoleItem,
  BufferedSnapshot,
  LiveModelOptions,
  LivePlayerModel,
  MediaTimeJump,
  MediaTimeSample,
  PresentedLane,
  PresentedSegment,
  PresentedStatus,
} from './presented';
export { useConduitModels, usePrefersReducedMotion } from './hooks';
export type { ConduitModels } from './hooks';
export { BLOCKED_FIELDS, CROSSING_FIELDS, GraftConduit } from './graft-conduit';
export { BufferedLane, MediaTimeLane, TelemetryReadout } from './live-parts';

/**
 * Export barrel (task 16.7): the disclosure gate state, the three export actions, and the gate UI.
 *
 * Only the gate component and the actions read the gate state. Playback, the conduit and the evidence
 * view must not import this barrel (a static test checks it).
 */
export {
  INITIAL_DISCLOSURE_STATE,
  reduceDisclosure,
  useDisclosureGate,
} from './disclosure-gate';
export type { DisclosureAction, DisclosureGateHandle, DisclosureState } from './disclosure-gate';
export {
  defaultExportDeps,
  downloadIssueMarkdown,
  enterBlindReplay,
  exportIssueMarkdown,
  exportUrlHash,
  exportZip,
  issueFileName,
  zipFileName,
} from './actions';
export type {
  BlindReplayResult,
  ExportDeps,
  IssueExportInput,
  IssueResult,
  UrlHashResult,
  ZipExportInput,
  ZipResult,
} from './actions';
export { MARKDOWN_MIME, ZIP_MIME, copyText, downloadBytes, navigateToHash } from './dom';
export type { CopyDeps, DownloadDeps } from './dom';
export {
  ISSUE_PLAYER_CONFIG,
  MAX_MATCHING_EVIDENCE_ITEMS,
  MAX_TRACE_SAMPLES,
  RECIPE_FILE_LINK,
  buildIssueInput,
  buildTrace,
  chooseRuntime,
  describeBrowser,
  describeRecord,
  recipeLinkFor,
} from './issue';
export type { IssueBuild, IssueBuildInput } from './issue';
export {
  DisclosureGate,
  EXCEEDS_BUDGET_HINT,
  ExportDepsProvider,
  GATE_HINT_CONFIRMED,
  GATE_HINT_UNCONFIRMED,
  REPLAY_HINT_CONFIRMED,
  REPLAY_HINT_UNCONFIRMED,
} from './disclosure-gate-panel';
export type { DisclosureGateProps } from './disclosure-gate-panel';

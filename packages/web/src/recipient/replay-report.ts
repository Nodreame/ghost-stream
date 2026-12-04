/**
 * What the replay driver observed about the replay itself (task 17.2; Requirements 22.3, 21.6).
 *
 * The report holds facts about the run (the runtime, whether Media Source Extensions exist, and why
 * each side stopped). It holds no telemetry and no Sender_Expectation. The driver writes it during
 * `replaying`; the reveal handler reads it afterwards, so the comparison can say "timed out" or "no
 * Media Source Extensions" instead of pretending the player was measured.
 */
import type { RuntimeVersion } from '../telemetry/types';
import type { ReplaySide } from './types';
/**
 * `ended`                  the media element reported `ended`.
 * `fatal-error`            `hls.js` raised a fatal ERROR (`detail` has its `details` value).
 * `timed-out`              the timeout guard stopped waiting.
 * `media-source-unsupported` the browser has no Media Source Extensions, so nothing was played.
 * `runtime-load-failed`    the pinned `hls.js` chunk did not load, or reported another version.
 * `session-failed`         a session could not be created or started.
 * `skipped`                no stream exists on this side (no Candidate_Patch applies).
 */
export type SideReason =
  | 'ended'
  | 'fatal-error'
  | 'timed-out'
  | 'media-source-unsupported'
  | 'runtime-load-failed'
  | 'session-failed'
  | 'skipped';
export interface SideReport {
  readonly outcome: 'ended' | 'failed' | 'skipped';
  readonly reason: SideReason;
  /** Short diagnostic text for the UI (an `hls.js` error detail or a typed error kind). */
  readonly detail: string | null;
}
export const MSE_UNSUPPORTED_REPLAY_MESSAGE =
  'This browser lacks Media Source Extensions, so the replay cannot produce player or observable evidence. The structural comparison still runs; player and observable layers are not measured.';
export type MseSupport = 'unknown' | 'supported' | 'unsupported';
export interface ReplayReport {
  /** The runtime selected when the replay started, or `null` before it started. */
  readonly runtimeVersion: RuntimeVersion | null;
  readonly mse: MseSupport;
  readonly broken: SideReport | null;
  readonly patched: SideReport | null;
  /** The timeout guard that was in force, in ms. */
  readonly timeoutMs: number | null;
}
export interface ReplayReportHolder {
  get(): ReplayReport;
  begin(runtimeVersion: RuntimeVersion, timeoutMs: number): void;
  setMse(mse: MseSupport): void;
  setSide(side: ReplaySide, report: SideReport): void;
  reset(): void;
}
const EMPTY: ReplayReport = Object.freeze({ runtimeVersion: null, mse: 'unknown', broken: null, patched: null, timeoutMs: null });
export function createReplayReport(): ReplayReportHolder {
  let report: ReplayReport = EMPTY;
  return {
    get: () => report,
    begin(runtimeVersion, timeoutMs) {
      report = { ...EMPTY, runtimeVersion, timeoutMs };
    },
    setMse(mse) {
      report = { ...report, mse };
    },
    setSide(side, sideReport) {
      // The first report of a side stands: a timeout after a real end must not rewrite history.
      if (report[side] !== null) return;
      report = { ...report, [side]: sideReport };
    },
    reset() {
      report = EMPTY;
    },
  };
}

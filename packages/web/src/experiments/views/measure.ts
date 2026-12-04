/**
 * Pure readouts of the F2, F4 and F5 views (task 16.6; Requirements 9.5, 9.6, 11.3 - 11.6, 12.3 - 12.6).
 *
 * Every function reads Telemetry_Collector records of ONE player and returns plain values. Nothing
 * here touches a player, the collector, or the DOM, and nothing here decides "reproduced": the
 * labels of F2 come from the gating helper in the view, and the labels below (`absorbed`,
 * `divergent`, the threshold verdict) are statements about recorded data only.
 *
 * A reading that has no data is `null` or `not-measured`. It is never filled in from a prediction.
 */
import type { RuntimeVersion, TelemetryRecord, TimeRangeTuple } from '../../telemetry/types';
import type { TrialPhase } from './runner';

// ---------------------------------------------------------------------------------------------
// Side-by-side comparison (F4)

export type Comparison = 'not-measured' | 'same' | 'divergent';

/** Two presented `mediaTime` values are the same when they differ by less than half a millisecond. */
export const MEDIA_TIME_EPSILON_S = 0.0005;

export const sameNumber = (a: number, b: number): boolean => a === b;
export const sameMediaTime = (a: number, b: number): boolean => Math.abs(a - b) < MEDIA_TIME_EPSILON_S;

/** `divergent` only when both values exist and differ. A missing value is `not-measured`. */
export function compareReadings<T>(a: T | null, b: T | null, same: (x: T, y: T) => boolean): Comparison {
  if (a === null || b === null) return 'not-measured';
  return same(a, b) ? 'same' : 'divergent';
}

// ---------------------------------------------------------------------------------------------
// Seek trial (F4)

export interface SeekMeasurement {
  /** The last `seek` stimulus of this player, or `null` before one was requested. */
  readonly stimulus: { readonly seq: number; readonly targetTime: number | null; readonly requestedBy: string } | null;
  /** How many `seek` stimuli this player recorded. A trial requests exactly one. */
  readonly stimulusCount: number;
  /** `frag.sn` of the first `hlsFragChanged` after the stimulus: the segment the player reports as playing. `player` layer. */
  readonly selectedSn: number | null;
  /** `frag.sn` of the first `hlsFragLoaded` after the stimulus, or `null` when the seek needed no load. `player` layer. */
  readonly firstLoadedSn: number | null;
  /** `mediaTime` of the first presented frame after the seek completed. `observable` layer. */
  readonly firstFrameMediaTime: number | null;
  /** `true` once the media element reported `seeked` after the stimulus. */
  readonly seekedRecorded: boolean;
}

const fragSn = (record: TelemetryRecord): number | null => {
  if (record.kind !== 'hls-event') return null;
  const value = record.summary['fragSn'];
  return typeof value === 'number' ? value : null;
};

/**
 * Reads one seek trial. Only records of `playerId` after its last `seek` stimulus count, so an
 * earlier segment or frame (before the stimulus) can never be reported as the result of the seek.
 *
 * The first presented frame is the first `requestVideoFrameCallback` record after the media element
 * reported `seeked` (the seek completion marker). When no `seeked` was recorded, it is the first frame
 * after the stimulus.
 */
export function measureSeek(records: readonly TelemetryRecord[], playerId: string): SeekMeasurement {
  const own = records.filter((r) => r.playerId === playerId);
  const stimuli = own.filter((r) => r.kind === 'stimulus' && r.action === 'seek');
  const last = stimuli[stimuli.length - 1];
  if (last === undefined || last.kind !== 'stimulus') {
    return {
      stimulus: null,
      stimulusCount: stimuli.length,
      selectedSn: null,
      firstLoadedSn: null,
      firstFrameMediaTime: null,
      seekedRecorded: false,
    };
  }
  const after = own.filter((r) => r.seq > last.seq);
  const seeked = after.find((r) => r.kind === 'media-event' && r.name === 'seeked');
  const frameFloor = seeked?.seq ?? last.seq;
  const changed = after.find((r) => r.kind === 'hls-event' && r.name === 'hlsFragChanged' && fragSn(r) !== null);
  const loaded = after.find((r) => r.kind === 'hls-event' && r.name === 'hlsFragLoaded' && fragSn(r) !== null);
  const frame = after.find((r) => r.kind === 'rvfc' && r.seq > frameFloor);
  return {
    stimulus: { seq: last.seq, targetTime: last.targetTime ?? null, requestedBy: last.requestedBy },
    stimulusCount: stimuli.length,
    selectedSn: changed === undefined ? null : fragSn(changed),
    firstLoadedSn: loaded === undefined ? null : fragSn(loaded),
    firstFrameMediaTime: frame !== undefined && frame.kind === 'rvfc' ? frame.mediaTime : null,
    seekedRecorded: seeked !== undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// Per-player readout (F5, and the F2 event lines)

export interface EventCount {
  readonly name: string;
  readonly count: number;
}

export interface ErrorEvent {
  readonly details: string;
  readonly fatal: boolean | null;
}

export interface PlayerReadout {
  readonly playerId: string;
  readonly buffered: {
    /** Latest sampled ranges, or `null` before any sample. */
    readonly latest: readonly TimeRangeTuple[] | null;
    /** Samples that held at least one range. Zero means nothing was observed yet. */
    readonly samplesWithData: number;
    /** Distinct holes seen in any sample, in first-seen order. */
    readonly holes: readonly TimeRangeTuple[];
  };
  /** Every `timestampOffset` value in the order recorded, per track. */
  readonly timestampOffsets: readonly { readonly track: string; readonly values: readonly number[] }[];
  /** `hls.js` events by name, in first-seen order. */
  readonly events: readonly EventCount[];
  /** `hls.js` ERROR events, in order. */
  readonly errors: readonly ErrorEvent[];
  readonly mediaTime: {
    readonly latest: number | null;
    readonly min: number | null;
    readonly max: number | null;
    readonly frames: number;
    /** `true` when `requestVideoFrameCallback` is missing and no frame was recorded. */
    readonly unavailable: boolean;
  };
}

const holeKey = (h: TimeRangeTuple): string => `${h[0].toFixed(2)}|${h[1].toFixed(2)}`;

export function readPlayer(records: readonly TelemetryRecord[], playerId: string): PlayerReadout {
  let latest: readonly TimeRangeTuple[] | null = null;
  let samplesWithData = 0;
  const holes = new Map<string, TimeRangeTuple>();
  const offsets = new Map<string, number[]>();
  const events = new Map<string, number>();
  const errors: ErrorEvent[] = [];
  let latestTime: number | null = null;
  let min: number | null = null;
  let max: number | null = null;
  let frames = 0;
  let unavailable = false;

  for (const r of records) {
    if (r.playerId !== playerId) continue;
    switch (r.kind) {
      case 'buffered':
        latest = r.ranges;
        if (r.ranges.length > 0) samplesWithData++;
        for (const hole of r.holes) if (!holes.has(holeKey(hole))) holes.set(holeKey(hole), hole);
        break;
      case 'timestampOffset': {
        const list = offsets.get(r.track) ?? [];
        list.push(r.value);
        offsets.set(r.track, list);
        break;
      }
      case 'hls-event': {
        events.set(r.name, (events.get(r.name) ?? 0) + 1);
        if (r.name === 'hlsError') {
          const details = r.summary['details'];
          const fatal = r.summary['fatal'];
          errors.push({
            details: typeof details === 'string' ? details : 'unknown',
            fatal: typeof fatal === 'boolean' ? fatal : null,
          });
        }
        break;
      }
      case 'rvfc':
        frames++;
        latestTime = r.mediaTime;
        min = min === null ? r.mediaTime : Math.min(min, r.mediaTime);
        max = max === null ? r.mediaTime : Math.max(max, r.mediaTime);
        break;
      case 'layer-status':
        unavailable = true;
        break;
      default:
        break;
    }
  }
  return {
    playerId,
    buffered: { latest, samplesWithData, holes: [...holes.values()] },
    timestampOffsets: [...offsets.entries()].map(([track, values]) => ({ track, values })),
    events: [...events.entries()].map(([name, count]) => ({ name, count })),
    errors,
    mediaTime: { latest: latestTime, min, max, frames, unavailable: unavailable && frames === 0 },
  };
}

// ---------------------------------------------------------------------------------------------
// F5 jump outcome and the threshold hypothesis

/**
 * `absorbed`       the run ended and no buffered hole was recorded.
 * `hole-observed`  at least one buffered hole was recorded.
 * `not-measured`   no data yet, or the run did not end, so "no hole" would be a guess.
 */
export type JumpOutcome = 'not-measured' | 'absorbed' | 'hole-observed';

export const OUTCOME_TEXT: Readonly<Record<JumpOutcome, string>> = {
  'not-measured': 'not measured',
  absorbed: 'absorbed',
  'hole-observed': 'hole observed',
};

/**
 * A jump is `absorbed` only when playback ran to its end (`phase === 'ended'`), the player layer has
 * `buffered` data, and no hole was recorded. A hole that was recorded is reported as `hole-observed`
 * at any time, because it is data. A run that timed out or failed without a hole stays `not-measured`:
 * absence of a hole in an unfinished run is not evidence of absorption.
 */
export function jumpOutcome(readout: PlayerReadout, phase: TrialPhase | null): JumpOutcome {
  if (readout.buffered.holes.length > 0) return 'hole-observed';
  if (phase !== 'ended' || readout.buffered.samplesWithData === 0) return 'not-measured';
  return 'absorbed';
}

export const HYPOTHESIS_LABEL = 'HYPOTHESIS — not yet supported';
export const HYPOTHESIS_CLAIM =
  'hls.js 1.6.13 compares the jump with the segment duration using `>`, and 1.7.4 uses `>=`. ' +
  'A jump of exactly one segment duration (+2.00 s) would then be handled differently by the two runtimes.';

export type ThresholdVerdict =
  | { readonly kind: 'hypothesis'; readonly label: string; readonly detail: string }
  | { readonly kind: 'supported'; readonly label: string; readonly detail: string }
  | { readonly kind: 'not-supported'; readonly label: string; readonly detail: string };

const outcomeLine = (outcomes: Readonly<Record<RuntimeVersion, JumpOutcome>>): string =>
  `1.6.13: ${OUTCOME_TEXT[outcomes['1.6.13']]}; 1.7.4: ${OUTCOME_TEXT[outcomes['1.7.4']]}`;

/**
 * Evaluates the `>` versus `>=` claim from the recorded outcomes of both runtimes at the exact
 * +2.00 s case. The code never assumes the two differ:
 *  - either runtime `not-measured`        -> HYPOTHESIS (the default)
 *  - both measured and different          -> supported by recorded evidence
 *  - both measured and equal              -> not supported by this run
 */
export function evaluateThresholdHypothesis(outcomes: Readonly<Record<RuntimeVersion, JumpOutcome>>): ThresholdVerdict {
  if (outcomes['1.6.13'] === 'not-measured' || outcomes['1.7.4'] === 'not-measured') {
    return { kind: 'hypothesis', label: HYPOTHESIS_LABEL, detail: outcomeLine(outcomes) };
  }
  if (outcomes['1.6.13'] !== outcomes['1.7.4']) {
    return {
      kind: 'supported',
      label: 'supported by recorded evidence',
      detail: outcomeLine(outcomes),
    };
  }
  return {
    kind: 'not-supported',
    label: 'not supported by this run',
    detail: `both runtimes recorded the same outcome (${OUTCOME_TEXT[outcomes['1.7.4']]}). ${outcomeLine(outcomes)}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Text helpers

export const fmtSeconds = (value: number | null, digits = 3): string => (value === null ? '—' : `${value.toFixed(digits)} s`);

export const fmtRanges = (ranges: readonly TimeRangeTuple[] | null): string =>
  ranges === null || ranges.length === 0
    ? 'none'
    : ranges.map(([s, e]) => `[${s.toFixed(2)}, ${e.toFixed(2)})`).join(' ');

/** `video: 0.000 → 30.000`, or `none recorded`. */
export function fmtOffsets(readout: PlayerReadout): string {
  if (readout.timestampOffsets.length === 0) return 'none recorded';
  return readout.timestampOffsets.map((o) => `${o.track}: ${o.values.map((v) => v.toFixed(3)).join(' → ')}`).join(' · ');
}

export function fmtEvents(readout: PlayerReadout): string {
  if (readout.events.length === 0) return 'none recorded';
  return readout.events.map((e) => `${e.name}${e.count > 1 ? ` ×${e.count}` : ''}`).join(' · ');
}

export function fmtErrors(readout: PlayerReadout): string {
  if (readout.errors.length === 0) return 'none recorded';
  return readout.errors.map((e) => `${e.details}${e.fatal === null ? '' : e.fatal ? ' (fatal)' : ' (non-fatal)'}`).join(' · ');
}

/**
 * Lane C, "Player presented", and the live-lane readouts (task 16.4; Requirements 18.4, 21.2).
 *
 * The ONLY inputs are Telemetry_Collector records:
 *
 *  - `rvfc` records (observable layer) give the presented `mediaTime` values;
 *  - `buffered` records (player layer) give buffered ranges and holes;
 *  - `waiting` records (player layer) are counted;
 *  - `layer-status` records say when the observable layer is unavailable.
 *
 * Architecture Invariant 2: a structural record can never populate lane C, an audio onset is not
 * a video frame, and when nothing was observed the result is an explicit `empty` lane. No value is
 * ever interpolated, defaulted, or copied from a structural analysis.
 *
 * Attribution of a presented frame to a segment is done on the RAW `mediaTime` against the
 * container sampled window of the primary track. No `initPTS` or base shift is undone here, so a
 * stream whose first `tfdt` is not 0 can show unattributed samples. They are counted, not hidden.
 */
import type { BufferedRecord, RuntimeVersion, TelemetryRecord } from '../telemetry/types';
import { fmtRange } from './format';
import type { ConduitModel } from './model';

export const NO_OBSERVATION_TEXT = 'no player observation yet — structural only';

/** `mediaTime` steps larger than this (seconds, either direction) are candidate jumps. */
export const DEFAULT_JUMP_THRESHOLD_S = 0.5;
/** Width of the live mediaTime window, wall-clock milliseconds. */
export const DEFAULT_WINDOW_MS = 30_000;

export interface MediaTimeSample {
  readonly seq: number;
  /** Collector clock, milliseconds. */
  readonly t: number;
  readonly mediaTime: number;
}

/** A `mediaTime` step with no stimulus or seek event between the two frames. Observable layer. */
export interface MediaTimeJump {
  readonly layer: 'observable';
  readonly fromMediaTime: number;
  readonly toMediaTime: number;
  readonly deltaS: number;
  readonly direction: 'forward' | 'backward';
  readonly t: number;
  readonly seq: number;
}

/** A buffered hole as sampled from the media element. Player layer. */
export interface BufferedHoleItem {
  readonly layer: 'player';
  readonly startS: number;
  readonly endS: number;
  readonly durationS: number;
  readonly rangeText: string;
}

export interface BufferedSnapshot {
  readonly layer: 'player';
  readonly ranges: ReadonlyArray<readonly [number, number]>;
  readonly holes: readonly BufferedHoleItem[];
  readonly currentTime: number | null;
  readonly t: number;
}

export interface PresentedSegment {
  readonly layer: 'observable';
  readonly index: number;
  readonly count: number;
  readonly firstMediaTime: number;
  readonly lastMediaTime: number;
}

export type PresentedStatus = 'empty' | 'observed' | 'unavailable';

/** Lane C for one player. */
export interface PresentedLane {
  readonly playerId: string;
  /** `empty`: no rvfc record. `unavailable`: the collector noted that rVFC is missing. */
  readonly status: PresentedStatus;
  readonly sampleCount: number;
  /** One entry per model segment; `null` where no frame was presented inside that window. */
  readonly perSegment: ReadonlyArray<PresentedSegment | null>;
  /** rvfc samples whose raw mediaTime lies in no container sampled window. */
  readonly unattributed: number;
  readonly jumps: readonly MediaTimeJump[];
  /** Buffered holes (player layer), annotated on lane C. Empty when no `buffered` record exists. */
  readonly bufferedHoles: readonly BufferedHoleItem[];
}

export interface LivePlayerModel {
  readonly playerId: string;
  readonly runtimeVersion: RuntimeVersion | null;
  readonly observable: PresentedStatus;
  /** Latest `buffered` sample, or `null` when none was recorded. */
  readonly buffered: BufferedSnapshot | null;
  readonly holeCount: number;
  readonly waitingCount: number;
  /** Latest presented mediaTime, or `null` when none. */
  readonly mediaTime: number | null;
  /** rvfc samples inside the window, oldest first. */
  readonly window: readonly MediaTimeSample[];
  /** Right edge of the window (collector clock, ms), or `null` with no records. */
  readonly windowEndT: number | null;
  readonly windowMs: number;
  readonly jumps: readonly MediaTimeJump[];
  readonly lastBufferedEnd: number | null;
}

const isRvfc = (r: TelemetryRecord): r is Extract<TelemetryRecord, { kind: 'rvfc' }> => r.kind === 'rvfc';

/** Records of one player in sequence order, structural records excluded. */
function ownRecords(records: readonly TelemetryRecord[], playerId: string): TelemetryRecord[] {
  return records.filter((r) => r.playerId === playerId && r.layer !== 'structural');
}

/**
 * `mediaTime` steps above `thresholdS` between consecutive presented frames, unless a stimulus
 * (harness seek) or a `seeking`/`seeked` media event lies between them: those explain the step.
 */
export function detectMediaTimeJumps(
  records: readonly TelemetryRecord[],
  playerId: string,
  thresholdS: number = DEFAULT_JUMP_THRESHOLD_S,
): MediaTimeJump[] {
  const jumps: MediaTimeJump[] = [];
  let previous: Extract<TelemetryRecord, { kind: 'rvfc' }> | null = null;
  let explained = false;
  const own = ownRecords(records, playerId).sort((a, b) => a.seq - b.seq);
  for (const record of own) {
    if (record.kind === 'stimulus' || (record.kind === 'media-event' && /^seek(ing|ed)$/.test(record.name))) {
      explained = true;
      continue;
    }
    if (!isRvfc(record)) continue;
    if (previous !== null && !explained) {
      const delta = record.mediaTime - previous.mediaTime;
      if (Math.abs(delta) > thresholdS) {
        jumps.push({
          layer: 'observable',
          fromMediaTime: previous.mediaTime,
          toMediaTime: record.mediaTime,
          deltaS: delta,
          direction: delta > 0 ? 'forward' : 'backward',
          t: record.t,
          seq: record.seq,
        });
      }
    }
    previous = record;
    explained = false;
  }
  return jumps;
}

function latestBuffered(own: readonly TelemetryRecord[]): BufferedRecord | null {
  for (let i = own.length - 1; i >= 0; i--) {
    const r = own[i]!;
    if (r.kind === 'buffered') return r;
  }
  return null;
}

function bufferedSnapshot(record: BufferedRecord | null): BufferedSnapshot | null {
  if (record === null) return null;
  return {
    layer: 'player',
    ranges: record.ranges,
    holes: record.holes.map(([startS, endS]) => ({
      layer: 'player' as const,
      startS,
      endS,
      durationS: endS - startS,
      rangeText: fmtRange(startS, endS),
    })),
    currentTime: record.currentTime,
    t: record.t,
  };
}

function observableStatus(own: readonly TelemetryRecord[], rvfcCount: number): PresentedStatus {
  if (rvfcCount > 0) return 'observed';
  return own.some((r) => r.kind === 'layer-status') ? 'unavailable' : 'empty';
}

/** Lane C for `playerId`, aligned to `model`'s segments. Pure. */
export function buildPresentedLane(
  model: ConduitModel,
  records: readonly TelemetryRecord[],
  playerId: string,
  jumpThresholdS: number = DEFAULT_JUMP_THRESHOLD_S,
): PresentedLane {
  const own = ownRecords(records, playerId).sort((a, b) => a.seq - b.seq);
  const rvfc = own.filter(isRvfc);
  const snapshot = bufferedSnapshot(latestBuffered(own));
  const perSegment: Array<PresentedSegment | null> = model.segments.map(() => null);
  let unattributed = 0;
  const windows = model.segments.map((segment) => {
    const primary = segment.sampled.find((s) => s.trackId === model.primaryTrackId);
    return primary !== undefined && primary.startS !== null && primary.endS !== null
      ? ([primary.startS, primary.endS] as const)
      : null;
  });
  for (const sample of rvfc) {
    const index = windows.findIndex((w) => w !== null && sample.mediaTime >= w[0] && sample.mediaTime < w[1]);
    if (index < 0) {
      unattributed++;
      continue;
    }
    const prior = perSegment[index];
    perSegment[index] = {
      layer: 'observable',
      index,
      count: (prior?.count ?? 0) + 1,
      firstMediaTime: prior === null || prior === undefined ? sample.mediaTime : Math.min(prior.firstMediaTime, sample.mediaTime),
      lastMediaTime: prior === null || prior === undefined ? sample.mediaTime : Math.max(prior.lastMediaTime, sample.mediaTime),
    };
  }
  return {
    playerId,
    status: observableStatus(own, rvfc.length),
    sampleCount: rvfc.length,
    perSegment,
    unattributed,
    jumps: detectMediaTimeJumps(records, playerId, jumpThresholdS),
    bufferedHoles: snapshot?.holes ?? [],
  };
}

export interface LiveModelOptions {
  readonly windowMs?: number;
  readonly jumpThresholdS?: number;
}

/** Readouts and the windowed mediaTime trace for one player. Pure. */
export function buildLivePlayerModel(
  records: readonly TelemetryRecord[],
  playerId: string,
  options: LiveModelOptions = {},
): LivePlayerModel {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const own = ownRecords(records, playerId).sort((a, b) => a.seq - b.seq);
  const rvfc = own.filter(isRvfc);
  const windowEndT = own.length === 0 ? null : Math.max(...own.map((r) => r.t));
  const window: MediaTimeSample[] =
    windowEndT === null
      ? []
      : rvfc
          .filter((r) => r.t >= windowEndT - windowMs)
          .map((r) => ({ seq: r.seq, t: r.t, mediaTime: r.mediaTime }));
  const buffered = bufferedSnapshot(latestBuffered(own));
  const lastRange = buffered?.ranges[buffered.ranges.length - 1];
  const latest = own[own.length - 1];
  return {
    playerId,
    runtimeVersion: latest?.runtimeVersion ?? null,
    observable: observableStatus(own, rvfc.length),
    buffered,
    holeCount: buffered?.holes.length ?? 0,
    waitingCount: own.filter((r) => r.kind === 'waiting').length,
    mediaTime: rvfc.length === 0 ? null : rvfc[rvfc.length - 1]!.mediaTime,
    window,
    windowEndT,
    windowMs,
    jumps: detectMediaTimeJumps(records, playerId, options.jumpThresholdS),
    lastBufferedEnd: lastRange === undefined ? null : lastRange[1],
  };
}

/**
 * Telemetry types (Requirements 21.1-21.3, 20.6).
 *
 * Architecture Invariant 2 (Blind Replay and Honest Telemetry): every record carries EXACTLY ONE
 * Evidence_Layer. The layer is fixed by the record `kind`, and the `TelemetryRecord` union encodes
 * that pairing, so a record with two layers or a mismatched layer does not type-check.
 *
 *   structural : container / playlist analyses. Written ONLY through `recordStructural`, which is
 *                the conduit for Core's pure analyses. The player never produces these.
 *   player     : `hls.js` events, `waiting`, `buffered`, `timestampOffset`, loader errors.
 *   observable : `requestVideoFrameCallback().mediaTime` and audio beat onsets.
 *
 * Telemetry is a Workbench-only value. This directory imports nothing from `@ghost-stream/core`, so
 * no telemetry record can reach a recipe, the Grafter input, or the Ghost_Stream_Output (21.5).
 */

export type EvidenceLayer = 'structural' | 'player' | 'observable';

/** The two pinned `hls.js` runtimes (Requirement 20.1). */
export type RuntimeVersion = '1.6.13' | '1.7.4';

/** `[start, end]` in seconds. */
export type TimeRangeTuple = readonly [start: number, end: number];

/** Primitive-only payload summary. Never holds live `hls.js` objects, so records stay plain data. */
export type SummaryValue = string | number | boolean | null;
export type PayloadSummary = Readonly<Record<string, SummaryValue>>;

interface BaseRecord {
  /** Monotonic per-collector sequence number. Orders records across players. */
  readonly seq: number;
  /** `performance.now()`-based milliseconds from the collector's (injectable) clock. */
  readonly t: number;
  /** Pinned runtime version in effect when the record was taken (Requirement 20.6). */
  readonly runtimeVersion: RuntimeVersion;
  /** Which player produced it, for example `'left'` or `'right'`. */
  readonly playerId: string;
}

/** One presented frame, from `requestVideoFrameCallback` (Requirement 21.1). */
export interface RvfcRecord extends BaseRecord {
  readonly layer: 'observable';
  readonly kind: 'rvfc';
  readonly mediaTime: number;
  readonly presentationTime: number;
  readonly expectedDisplayTime?: number;
  readonly presentedFrames?: number;
}

/** Audio beat onset (F3 click track), observable layer. */
export interface AudioOnsetRecord extends BaseRecord {
  readonly layer: 'observable';
  readonly kind: 'audio-onset';
  readonly mediaTime: number;
  readonly level?: number;
}

/**
 * Collector note about the observable layer itself (for example `unavailable` when
 * `requestVideoFrameCallback` is missing, Requirement 21.6). It is a status, not an observation, so
 * it can never satisfy a fault signature.
 */
export interface LayerStatusRecord extends BaseRecord {
  readonly layer: 'observable';
  readonly kind: 'layer-status';
  readonly status: 'unavailable';
  readonly reason: string;
}

export interface WaitingRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'waiting';
  readonly currentTime: number | null;
}

/** Sampled `buffered` ranges plus detected holes between consecutive ranges. */
export interface BufferedRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'buffered';
  readonly ranges: readonly TimeRangeTuple[];
  readonly holes: readonly TimeRangeTuple[];
  readonly currentTime: number | null;
}

/** `SourceBuffer.timestampOffset` as read from a SourceBuffer exposed in an `hls.js` payload. */
export interface TimestampOffsetRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'timestampOffset';
  readonly track: string;
  readonly value: number;
}

/** An `hls.js` event or ERROR. For ERROR, `name` is the event name and `summary.details` the detail. */
export interface HlsEventRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'hls-event';
  readonly name: string;
  readonly summary: PayloadSummary;
}

/** Local loader failure, for example the Virtual_Loader's `missing URI: ...` diagnostic. */
export interface LoaderErrorRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'loader-error';
  readonly diagnostic: string;
}

/** Media element events such as `canplay`, `playing`, `seeking`, `seeked`, `ended`. */
export interface MediaEventRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'media-event';
  readonly name: string;
  readonly currentTime: number | null;
}

/**
 * A stimulus the harness applied (for example a seek) and who requested it. It documents what was
 * done to the player; it is context, not evidence, and never satisfies a fault signature.
 */
export interface StimulusRecord extends BaseRecord {
  readonly layer: 'player';
  readonly kind: 'stimulus';
  readonly action: string;
  readonly requestedBy: string;
  readonly targetTime?: number;
}

/** A Core analysis result (for example the F1 hole) passed through the conduit. */
export interface StructuralRecord extends BaseRecord {
  readonly layer: 'structural';
  readonly kind: 'structural';
  readonly analysis: string;
  readonly summary: PayloadSummary;
}

export type TelemetryRecord =
  | RvfcRecord
  | AudioOnsetRecord
  | LayerStatusRecord
  | WaitingRecord
  | BufferedRecord
  | TimestampOffsetRecord
  | HlsEventRecord
  | LoaderErrorRecord
  | MediaEventRecord
  | StimulusRecord
  | StructuralRecord;

export type TelemetryKind = TelemetryRecord['kind'];

/** Records that may count as evidence: `player` or `observable` layer only. */
export type EvidenceRecord = Exclude<TelemetryRecord, StructuralRecord>;

/** Kinds that are context or status and can never be evidence of a fault. */
export const NON_EVIDENCE_KINDS: ReadonlySet<TelemetryKind> = new Set<TelemetryKind>([
  'stimulus',
  'layer-status',
  'structural',
]);

export interface PlayerContext {
  readonly runtimeVersion: RuntimeVersion;
  readonly playerId: string;
}

/** Availability of the observable layer for a player. */
export type ObservableStatus = 'idle' | 'available' | 'unavailable';

export type TelemetryEvent =
  | { readonly type: 'record'; readonly record: TelemetryRecord }
  | { readonly type: 'cleared'; readonly playerId?: string }
  | { readonly type: 'status'; readonly playerId: string; readonly status: ObservableStatus };

export type TelemetryListener = (event: TelemetryEvent) => void;

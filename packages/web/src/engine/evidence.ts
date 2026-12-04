/**
 * Evidence readouts for the comparison engine (task 16.3; Requirements 8.5, 8.6, 21.4).
 *
 * Everything here is a pure function of Telemetry_Collector records. The "reproduced" decision is
 * delegated to the gating helper `decideReproduced` with the `f1Signature`, which only ever looks
 * at `player` and `observable` records. Structural records, stimuli, and layer-status notes cannot
 * satisfy it (Architecture Invariant 2).
 */
import {
  NOT_OBSERVED_LABEL,
  decideReproduced,
  f1Signature,
  type EvidenceLayer,
  type EvidenceRecord,
  type FaultSignature,
  type RuntimeVersion,
  type TelemetryRecord,
  type TimeRangeTuple,
} from '../telemetry';

/** Which output the right player plays. */
export type RightVariant = 'broken' | 'patched';

export const REPRODUCED_PLAYER_LABEL = 'REPRODUCED (player evidence)';
export const REPRODUCED_OBSERVABLE_LABEL = 'REPRODUCED (observable evidence)';
export const REPRODUCED_BOTH_LABEL = 'REPRODUCED (player + observable evidence)';
/** Shown where a "structurally present" claim would not be true (patched output, dropped folder). */
export const NOT_OBSERVED_NEUTRAL_LABEL = 'F1 signature not observed';

export type FaultStatus =
  | {
      readonly reproduced: true;
      readonly label: string;
      /** Evidence layers of the matching records, never `structural`. */
      readonly layers: readonly Exclude<EvidenceLayer, 'structural'>[];
      readonly evidenceCount: number;
    }
  | { readonly reproduced: false; readonly label: string };

/** The F1 status is the generic fault status; the name is kept for the hero readouts. */
export type F1Status = FaultStatus;

export interface F1StatusOptions {
  readonly playerId: string;
  /** Only records from this runtime count (Requirement 8.6). Omit to accept any runtime. */
  readonly runtimeVersion?: RuntimeVersion | undefined;
  /**
   * Whether the F1 structure is expected in this stream. `true` yields the canonical
   * `structurally present, not observed` label; `false` (patched output, unknown dropped folder)
   * yields a neutral label that makes no structural claim.
   */
  readonly structurallyPresent: boolean;
}

export interface SignatureStatusOptions {
  /** Players whose records may satisfy the signature. Records of any other player never count. */
  readonly playerIds: readonly string[];
  /** Only records from this runtime count (Requirement 8.6). Omit to accept any runtime. */
  readonly runtimeVersion?: RuntimeVersion | undefined;
  readonly structurallyPresent: boolean;
  /** Label when `structurallyPresent` is `false`. */
  readonly neutralLabel?: string;
}

/**
 * The label of one fault for a set of players: `REPRODUCED ...` only when the gating helper
 * `decideReproduced` matches a real `player` or `observable` record of one of `playerIds`.
 * Structural records, stimuli and layer-status notes are filtered out by the helper itself.
 */
export function signatureStatusFor(
  records: readonly TelemetryRecord[],
  signature: FaultSignature,
  options: SignatureStatusOptions,
): FaultStatus {
  const evidence: EvidenceRecord[] = [];
  for (const playerId of options.playerIds) {
    const decision = decideReproduced(records, signature, {
      playerId,
      ...(options.runtimeVersion !== undefined ? { runtimeVersion: options.runtimeVersion } : {}),
    });
    if (decision.reproduced) evidence.push(...decision.evidence);
  }
  if (evidence.length === 0) {
    return {
      reproduced: false,
      label: options.structurallyPresent ? NOT_OBSERVED_LABEL : (options.neutralLabel ?? NOT_OBSERVED_NEUTRAL_LABEL),
    };
  }
  const layers = [...new Set(evidence.map((r) => r.layer))].sort() as Array<Exclude<EvidenceLayer, 'structural'>>;
  const label =
    layers.length > 1
      ? REPRODUCED_BOTH_LABEL
      : layers[0] === 'observable'
        ? REPRODUCED_OBSERVABLE_LABEL
        : REPRODUCED_PLAYER_LABEL;
  return { reproduced: true, label, layers, evidenceCount: evidence.length };
}

/** The F1 label of one player: `REPRODUCED ...` only when the gating helper matches a real record. */
export function f1StatusFor(records: readonly TelemetryRecord[], options: F1StatusOptions): F1Status {
  return signatureStatusFor(records, f1Signature(), {
    playerIds: [options.playerId],
    runtimeVersion: options.runtimeVersion,
    structurallyPresent: options.structurallyPresent,
    neutralLabel: NOT_OBSERVED_NEUTRAL_LABEL,
  });
}

/** How much recorded data exists per evidence layer for one player. */
export interface EvidencePresence {
  /** `hls.js` events, media events, `waiting`, `buffered`: stimuli are context and are not counted. */
  readonly player: number;
  /** Presented frames and audio onsets. */
  readonly observable: number;
  /** `true` when the collector noted that `requestVideoFrameCallback` is missing. */
  readonly observableUnavailable: boolean;
}

export function evidencePresence(records: readonly TelemetryRecord[], playerId: string): EvidencePresence {
  let player = 0;
  let observable = 0;
  let observableUnavailable = false;
  for (const r of records) {
    if (r.playerId !== playerId) continue;
    if (r.layer === 'player' && r.kind !== 'stimulus') player++;
    else if (r.layer === 'observable') {
      if (r.kind === 'layer-status') observableUnavailable = true;
      else observable++;
    }
  }
  return { player, observable, observableUnavailable };
}

/** The latest presented `mediaTime` of one player, or `null` when no frame was observed. */
export function latestMediaTime(records: readonly TelemetryRecord[], playerId: string): number | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.playerId === playerId && r.kind === 'rvfc') return r.mediaTime;
  }
  return null;
}

/**
 * Player-layer summary of one run of the right player, used for the before/after readout. It is
 * measured from `buffered` records only; it never reads playlists, so a patched run is "no hole
 * observed", never "fixed".
 */
export interface RunSummary {
  readonly variant: RightVariant;
  readonly runtimeVersion: RuntimeVersion | null;
  /** `buffered` samples that held at least one range. Zero means nothing was observed yet. */
  readonly samplesWithData: number;
  /** Distinct holes seen in any sample, in first-seen order. */
  readonly holes: readonly TimeRangeTuple[];
  readonly firstHole: TimeRangeTuple | null;
}

const holeKey = (h: TimeRangeTuple): string => `${h[0].toFixed(2)}|${h[1].toFixed(2)}`;

export function summarizeRun(
  records: readonly TelemetryRecord[],
  options: { readonly playerId: string; readonly variant: RightVariant; readonly runtimeVersion?: RuntimeVersion | null },
): RunSummary {
  let samplesWithData = 0;
  let runtimeVersion: RuntimeVersion | null = options.runtimeVersion ?? null;
  const seen = new Map<string, TimeRangeTuple>();
  for (const r of records) {
    if (r.playerId !== options.playerId || r.kind !== 'buffered') continue;
    if (runtimeVersion === null) runtimeVersion = r.runtimeVersion;
    if (r.ranges.length > 0) samplesWithData++;
    for (const hole of r.holes) {
      const key = holeKey(hole);
      if (!seen.has(key)) seen.set(key, hole);
    }
  }
  const holes = [...seen.values()];
  return { variant: options.variant, runtimeVersion, samplesWithData, holes, firstHole: holes[0] ?? null };
}

/** Text of a run summary. Says "no buffered hole observed" only when data exists and no hole was seen. */
export function describeRun(summary: RunSummary | null, live: boolean): string {
  if (summary === null || summary.samplesWithData === 0) return 'no player observation yet';
  if (summary.holes.length === 0) return live ? 'no buffered hole observed so far' : 'no buffered hole observed';
  const [start, end] = summary.firstHole!;
  const plural = summary.holes.length === 1 ? 'hole' : 'holes';
  return `${summary.holes.length} buffered ${plural} observed, first [${start.toFixed(2)}, ${end.toFixed(2)})`;
}

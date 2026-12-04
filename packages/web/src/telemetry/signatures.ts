import {
  NON_EVIDENCE_KINDS,
  type EvidenceRecord,
  type RuntimeVersion,
  type TelemetryRecord,
} from './types';

/**
 * "Reproduced" gating (Requirements 21.4, 8.5, 8.6, Architecture Invariant 2).
 *
 * A fault is "reproduced" only when a `player` or `observable` record from real playback matches
 * the fault signature. `structural` records, stimuli, and layer-status notes are filtered out
 * BEFORE any signature runs, so no signature, built-in or custom, can be satisfied by them.
 */

export const NOT_OBSERVED_LABEL = 'structurally present, not observed' as const;

type EvidenceLayerName = EvidenceRecord['layer'];

export interface FaultSignature {
  readonly id: string;
  readonly description: string;
  /** Layers this signature may be satisfied from. Never includes `structural`. */
  readonly layers: readonly EvidenceLayerName[];
  /** `all` is the scoped record list (ordered by `seq`) and `index` is the position of `record`. */
  match(record: EvidenceRecord, all: readonly TelemetryRecord[], index: number): boolean;
}

export type ReproducedDecision =
  | { readonly reproduced: true; readonly evidence: readonly EvidenceRecord[] }
  | { readonly reproduced: false; readonly label: typeof NOT_OBSERVED_LABEL };

export interface DecideOptions {
  /** Only consider records from this runtime (Requirement 8.6 labels per runtime). */
  readonly runtimeVersion?: RuntimeVersion;
  readonly playerId?: string;
}

export function decideReproduced(
  records: readonly TelemetryRecord[],
  signature: FaultSignature,
  options: DecideOptions = {},
): ReproducedDecision {
  const scoped = records.filter(
    (r) =>
      (options.runtimeVersion === undefined || r.runtimeVersion === options.runtimeVersion) &&
      (options.playerId === undefined || r.playerId === options.playerId),
  );
  const evidence: EvidenceRecord[] = [];
  scoped.forEach((record, index) => {
    if (record.layer === 'structural' || NON_EVIDENCE_KINDS.has(record.kind)) return;
    if (!signature.layers.includes(record.layer)) return;
    if (signature.match(record, scoped, index)) evidence.push(record);
  });
  return evidence.length > 0
    ? { reproduced: true, evidence }
    : { reproduced: false, label: NOT_OBSERVED_LABEL };
}

/** Combines signatures: matches when any member matches within its own layers. */
export function anyOfSignatures(
  id: string,
  description: string,
  members: readonly FaultSignature[],
): FaultSignature {
  const layers = [...new Set(members.flatMap((m) => m.layers))];
  return {
    id,
    description,
    layers,
    match: (record, all, index) =>
      members.some((m) => m.layers.includes(record.layer) && m.match(record, all, index)),
  };
}

/** Default tolerance for matching a hole edge, seconds. */
export const DEFAULT_EDGE_TOLERANCE_S = 0.1;

/**
 * `player` layer: a sampled `buffered` record has a hole whose edges are within `eps` of
 * `[start, end)`. For F1 that is the `[2.00, 3.25)` gap between buffered ranges.
 */
export function bufferedHoleSignature(
  start: number,
  end: number,
  eps: number = DEFAULT_EDGE_TOLERANCE_S,
): FaultSignature {
  return {
    id: `buffered-hole[${start},${end})`,
    description: `buffered ranges show a hole near [${start}, ${end}) (+/- ${eps}s)`,
    layers: ['player'],
    match: (record) =>
      record.kind === 'buffered' &&
      record.holes.some(([s, e]) => Math.abs(s - start) <= eps && Math.abs(e - end) <= eps),
  };
}

/**
 * `observable` layer: two consecutive presented frames of the same player straddle the hole,
 * the earlier `mediaTime` at or before `start` and the later at or after `end`, which is a visible
 * jump of about the hole width. A jump with a harness `stimulus` (for example a seek) recorded
 * between the two frames is ignored, because the harness, not the stream, caused it.
 */
export function rvfcJumpSignature(
  start: number,
  end: number,
  eps: number = DEFAULT_EDGE_TOLERANCE_S,
): FaultSignature {
  return {
    id: `rvfc-jump[${start},${end})`,
    description: `presented mediaTime jumps across [${start}, ${end}) (+/- ${eps}s)`,
    layers: ['observable'],
    match: (record, all, index) => {
      if (record.kind !== 'rvfc') return false;
      for (let i = index - 1; i >= 0; i--) {
        const prior = all[i]!;
        if (prior.playerId !== record.playerId || prior.runtimeVersion !== record.runtimeVersion) continue;
        if (prior.kind === 'stimulus') return false;
        if (prior.kind !== 'rvfc') continue;
        return prior.mediaTime <= start + eps && record.mediaTime >= end - eps;
      }
      return false;
    },
  };
}

/**
 * `player` layer: a `waiting` event with the playhead at the leading edge of the hole, within
 * `eps` of `start`. This is the weakest F1 signal: startup and ordinary underruns also fire
 * `waiting`, but those happen at other playhead positions. Prefer the buffered or rVFC signatures
 * as the primary evidence; this one documents a stall consistent with the hole.
 */
export function waitingAtEdgeSignature(start: number, eps: number = 0.15): FaultSignature {
  return {
    id: `waiting-at[${start}]`,
    description: `waiting event with the playhead within ${eps}s of ${start}`,
    layers: ['player'],
    match: (record) =>
      record.kind === 'waiting' && record.currentTime !== null && Math.abs(record.currentTime - start) <= eps,
  };
}

/**
 * F1 (Requirement 8.5/8.6): the `[2.00, 3.25)` hole, seen as a `buffered` hole, a `waiting` stall at
 * 2.00, or a presented-frame `mediaTime` jump across it. Tolerances are deliberately loose
 * (0.1 s edges) because players quantize and offset timestamps differently across runtimes.
 */
export function f1Signature(
  start = 2.0,
  end = 3.25,
  eps: number = DEFAULT_EDGE_TOLERANCE_S,
): FaultSignature {
  return anyOfSignatures(
    'F1',
    `F1 timeline hole [${start}, ${end}) observed in playback`,
    [bufferedHoleSignature(start, end, eps), waitingAtEdgeSignature(start), rvfcJumpSignature(start, end, eps)],
  );
}

/** `player` layer: `fragGap`, as an `hls.js` event name or as an ERROR `details` value. */
export const fragGapSignature: FaultSignature = {
  id: 'fragGap',
  description: 'hls.js reported fragGap',
  layers: ['player'],
  match: (record) =>
    record.kind === 'hls-event' &&
    (record.name === 'fragGap' ||
      record.name === 'hlsFragGap' ||
      record.summary['details'] === 'fragGap'),
};

/** `player` layer: the Virtual_Loader's local `missing URI: ...` diagnostic (Requirement 19.2). */
export const missingUriSignature: FaultSignature = {
  id: 'missing-uri',
  description: 'loader failed locally with a missing-URI diagnostic',
  layers: ['player'],
  match: (record) => record.kind === 'loader-error' && /missing URI/i.test(record.diagnostic),
};

/**
 * F2: `fragGap` for the phantom gap, or the missing-URI loader error. The two mean different things
 * (a phantom gap on a segment that exists versus a segment that is genuinely absent). Use
 * `fragGapSignature` and `missingUriSignature` separately when that distinction must be shown.
 */
export const f2Signature: FaultSignature = anyOfSignatures(
  'F2',
  'F2 gap handling observed in playback (fragGap or missing-URI loader error)',
  [fragGapSignature, missingUriSignature],
);

/**
 * Evidence ledger and per-runtime status of one experiment (task 16.5; Requirements 18.7, 8.6, 21.4).
 *
 * Everything here is a pure function of Telemetry_Collector records. Reproduction labels come from
 * `signatureStatusFor`, which delegates to the gating helper `decideReproduced`, so only `player` and
 * `observable` records of the experiment's own players can produce a `REPRODUCED ...` label. The
 * hero's F1 labels come from the same function, so the two views cannot disagree about the same data.
 *
 * Reading these functions never writes to the collector, and nothing here imports the Grafter.
 */
import { NOT_OBSERVED_LABEL } from '../telemetry/signatures';
import type { EvidenceLayer, RuntimeVersion, TelemetryRecord } from '../telemetry/types';
import { evidencePresence, signatureStatusFor } from '../engine/evidence';
import { NO_SIGNATURE_LABEL, RUNTIME_ORDER, experimentPlayerIds } from './catalog';
import type { ExperimentDescriptor } from './catalog';

export const NOT_MEASURED_TEXT = 'not measured';
export const NONE_RECORDED_TEXT = 'none recorded';
export const UNAVAILABLE_TEXT = 'unavailable';

export type LedgerState = 'recorded' | 'none' | 'unavailable';

export interface LedgerRow {
  readonly layer: EvidenceLayer;
  readonly state: LedgerState;
  /** Number of recorded items. For `structural` it is the number of Core findings. */
  readonly count: number;
  /** `recorded (n)`, `none recorded`, or `unavailable`. */
  readonly text: string;
  /** Where the data of this row comes from. */
  readonly source: string;
}

const recordedText = (count: number): string => `recorded (${count})`;

/**
 * One row per Evidence_Layer for the players of one experiment.
 *
 * `structuralCount` is the number of structural findings Core's analyses produced for the experiment.
 * The `player` and `observable` rows count only records of `playerIds`, and a `stimulus` (something
 * the harness did) never counts as data. A player that has no `requestVideoFrameCallback` makes the
 * `observable` row `unavailable` (Requirement 21.6) unless an observable record exists anyway.
 */
export function buildLedger(
  records: readonly TelemetryRecord[],
  playerIds: readonly string[],
  structuralCount: number,
): readonly LedgerRow[] {
  let player = 0;
  let observable = 0;
  let unavailable = false;
  for (const playerId of playerIds) {
    const presence = evidencePresence(records, playerId);
    player += presence.player;
    observable += presence.observable;
    unavailable = unavailable || presence.observableUnavailable;
  }
  return [
    {
      layer: 'structural',
      state: structuralCount > 0 ? 'recorded' : 'none',
      count: structuralCount,
      text: structuralCount > 0 ? recordedText(structuralCount) : NONE_RECORDED_TEXT,
      source: 'Core analyses of the grafted output',
    },
    {
      layer: 'player',
      state: player > 0 ? 'recorded' : 'none',
      count: player,
      text: player > 0 ? recordedText(player) : NONE_RECORDED_TEXT,
      source: 'hls.js events, buffered ranges, timestampOffset',
    },
    {
      layer: 'observable',
      state: observable > 0 ? 'recorded' : unavailable ? 'unavailable' : 'none',
      count: observable,
      text: observable > 0 ? recordedText(observable) : unavailable ? UNAVAILABLE_TEXT : NONE_RECORDED_TEXT,
      source: 'requestVideoFrameCallback mediaTime, audio onset',
    },
  ];
}

export interface RuntimeMeasurement {
  readonly player: number;
  readonly observable: number;
  readonly observableUnavailable: boolean;
  /** `true` when at least one `player` or `observable` record exists for this runtime. */
  readonly measured: boolean;
  /** `not measured`, or the number of records per layer. */
  readonly text: string;
}

export interface RuntimeRow {
  readonly caseId: string;
  readonly caseTitle: string;
  readonly runtimeVersion: RuntimeVersion;
  /** The claim label. Never `REPRODUCED ...` without a matching `player` or `observable` record. */
  readonly label: string;
  readonly reproduced: boolean;
  /** Layers of the matching records. Empty unless `reproduced`. */
  readonly layers: readonly Exclude<EvidenceLayer, 'structural'>[];
  /** `false` when the case has no honest signature, so no record can ever reproduce it. */
  readonly hasSignature: boolean;
  /** Why there is no signature. */
  readonly note: string | null;
  readonly hypothesis: string | null;
  readonly measurement: RuntimeMeasurement;
}

function measurementFor(records: readonly TelemetryRecord[], playerIds: readonly string[]): RuntimeMeasurement {
  let player = 0;
  let observable = 0;
  let unavailable = false;
  for (const playerId of playerIds) {
    const presence = evidencePresence(records, playerId);
    player += presence.player;
    observable += presence.observable;
    unavailable = unavailable || presence.observableUnavailable;
  }
  const measured = player + observable > 0;
  const parts = [`player ${player}`, unavailable && observable === 0 ? 'observable unavailable' : `observable ${observable}`];
  return {
    player,
    observable,
    observableUnavailable: unavailable,
    measured,
    text: measured ? `measured · ${parts.join(' · ')}` : NOT_MEASURED_TEXT,
  };
}

/**
 * One row per case and pinned runtime, newest runtime first. Records of one runtime never affect the
 * row of the other, because the records are filtered by their `runtimeVersion` stamp first.
 */
export function buildRuntimeRows(
  records: readonly TelemetryRecord[],
  experiment: ExperimentDescriptor,
): readonly RuntimeRow[] {
  const rows: RuntimeRow[] = [];
  for (const experimentCase of experiment.cases) {
    for (const runtimeVersion of RUNTIME_ORDER) {
      const scoped = records.filter((r) => r.runtimeVersion === runtimeVersion);
      const measurement = measurementFor(scoped, experimentCase.playerIds);
      if (experimentCase.signature === null) {
        rows.push({
          caseId: experimentCase.id,
          caseTitle: experimentCase.title,
          runtimeVersion,
          label: NO_SIGNATURE_LABEL,
          reproduced: false,
          layers: [],
          hasSignature: false,
          note: experimentCase.noSignatureNote,
          hypothesis: experimentCase.hypothesis,
          measurement,
        });
        continue;
      }
      const status = signatureStatusFor(scoped, experimentCase.signature, {
        playerIds: experimentCase.playerIds,
        runtimeVersion,
        structurallyPresent: true,
      });
      rows.push({
        caseId: experimentCase.id,
        caseTitle: experimentCase.title,
        runtimeVersion,
        label: status.label,
        reproduced: status.reproduced,
        layers: status.reproduced ? status.layers : [],
        hasSignature: true,
        note: null,
        hypothesis: experimentCase.hypothesis,
        measurement,
      });
    }
  }
  return rows;
}

/** All players of an experiment, for the ledger. */
export function ledgerFor(
  records: readonly TelemetryRecord[],
  experiment: ExperimentDescriptor,
  structuralCount: number,
): readonly LedgerRow[] {
  return buildLedger(records, experimentPlayerIds(experiment), structuralCount);
}

/** The canonical not-observed label, re-exported so callers need not import telemetry. */
export const STRUCTURALLY_PRESENT_LABEL = NOT_OBSERVED_LABEL;

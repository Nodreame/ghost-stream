/**
 * Fault_Experiment catalog (task 16.5; Requirements 18.5, 18.7, 8.6, 9.x - 12.x).
 *
 * Static descriptors of F1 to F5: plain-English summary, the preset recipe builders of each case, the
 * public donor, the telemetry fault signature that may justify a "reproduced" label, and the players
 * whose records belong to the experiment.
 *
 * ## Signatures are honest
 *
 * A signature is defined only where a `player` or `observable` record can support it:
 *
 *  - F1  `f1Signature()`: buffered hole, `waiting` at the hole edge, or a presented-frame jump.
 *  - F2  phantom case `fragGapSignature`; missing case `missingUriSignature`. They mean different
 *        things, so each case has its own.
 *  - F3  none. The observable evidence is the audio beat onset next to the video flash, and nothing
 *        captures an onset yet, so no signature is defined.
 *  - F4  none. The claim is a difference between two trials (cold seek, warm seek), which one record
 *        cannot show. The experiment view (task 16.6) compares the pair.
 *  - F5  buffered hole or presented-frame jump at the jump. Which `hls.js` version absorbs the
 *        +2.00 s jump is a HYPOTHESIS until a runtime's records support it (Requirement 12.5).
 *
 * ## Player ids
 *
 * The collector has no stream identity, so the panel keeps experiments apart by player id. F1 reads the
 * hero's right (Ghost Donor) player. The other experiments read ids that only their own live views
 * (task 16.6) attach, so records of the F1 playback can never label F2 to F5.
 *
 * Nothing here imports the Grafter's inputs other than public recipes, and nothing reads telemetry.
 */
import {
  F3_PRESET_DRIFT,
  F3_PRESET_OFFSET,
  F2_PRESET_TARGET_SEGMENT_INDEX,
  buildF1Recipe,
  buildF2CounterExampleRecipe,
  buildF2Recipe,
  buildF3Recipe,
  buildF4PresetRecipe,
  buildF5AbsorbedJumpRecipe,
  buildF5BoundaryRecipe,
} from '@ghost-stream/core';
import type { Rational, TimelineRecipe } from '@ghost-stream/core';
import type { DonorId } from '../app-data/donors';
import {
  anyOfSignatures,
  bufferedHoleSignature,
  f1Signature,
  fragGapSignature,
  missingUriSignature,
  rvfcJumpSignature,
} from '../telemetry/signatures';
import type { FaultSignature } from '../telemetry/signatures';
import type { RuntimeVersion } from '../telemetry/types';

export const FAULT_IDS = ['F1', 'F2', 'F3', 'F4', 'F5'] as const;
export type FaultId = (typeof FAULT_IDS)[number];

/** The player id of the hero's right (Ghost Donor) player. Same value as `RIGHT_PLAYER_ID`. */
export const GHOST_PLAYER_ID = 'right';

/** The two pinned runtimes, newest first (the order of the runtime switcher). */
export const RUNTIME_ORDER = ['1.7.4', '1.6.13'] as const satisfies readonly RuntimeVersion[];

/** Which Candidate_Patch transform an experiment uses (Requirement 13.1). */
export type PatchKind = 'insert-discontinuity' | 'remove-gap' | 'align-audio' | 'correct-extinf';

/** Optional preset parameters. Only F3 has any: its signed offset and drift. */
export interface ExperimentParams {
  readonly f3?: { readonly offset: Rational; readonly drift: Rational };
}

export const NO_SIGNATURE_LABEL = 'structural only — no observable signature defined yet';

export interface ExperimentCaseDescriptor {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  /** Id of the matching entry of Core's `builtInPresets` (the short-code identity of this recipe). */
  readonly presetId: string;
  readonly buildRecipe: (params?: ExperimentParams) => TimelineRecipe;
  /** `null` when no honest signature exists. The panel then never labels the case reproduced. */
  readonly signature: FaultSignature | null;
  /** Why there is no signature. Set exactly when `signature` is `null`. */
  readonly noSignatureNote: string | null;
  /** Players whose records belong to this case. Records of any other player never label it. */
  readonly playerIds: readonly string[];
  /** Whether the experiment's Candidate_Patch applies to this case. */
  readonly patchable: boolean;
  /** Why the patch does not apply. Set exactly when `patchable` is `false`. */
  readonly patchNote: string | null;
  /** A claim that stays a hypothesis until recorded evidence supports it (Requirement 12.5). */
  readonly hypothesis: string | null;
}

export interface ExperimentDescriptor {
  readonly id: FaultId;
  readonly title: string;
  /** One plain-English line. */
  readonly summary: string;
  readonly donorId: DonorId;
  readonly patchKind: PatchKind;
  readonly cases: readonly ExperimentCaseDescriptor[];
}

const F2_TARGET = F2_PRESET_TARGET_SEGMENT_INDEX;

const F5_HYPOTHESIS =
  'Hypothesis, not a finding: hls.js 1.6.13 may treat a jump of exactly one segment duration differently from 1.7.4 ' +
  '(`>` versus `>=` threshold). It stays a hypothesis until a runtime\'s recorded evidence supports it.';

export const EXPERIMENTS: readonly ExperimentDescriptor[] = [
  {
    id: 'F1',
    title: 'TFDT clock jump',
    summary: 'A forward tfdt jump of 1.25 s with no #EXT-X-DISCONTINUITY leaves a real hole in the timeline.',
    donorId: 'donor-video-2s',
    patchKind: 'insert-discontinuity',
    cases: [
      {
        id: 'default',
        title: 'F1 TFDT clock jump',
        summary: 'Segment starts 0, 3.25, 5.25, 7.25 s: the timeline has a hole at [2.00, 3.25).',
        presetId: 'f1-tfdt-jump',
        buildRecipe: () => buildF1Recipe(),
        signature: f1Signature(),
        noSignatureNote: null,
        playerIds: [GHOST_PLAYER_ID],
        patchable: true,
        patchNote: null,
        hypothesis: null,
      },
    ],
  },
  {
    id: 'F2',
    title: 'Phantom EXT-X-GAP',
    summary:
      'The playlist tags a segment that exists as #EXT-X-GAP, so the player may skip it. A genuinely missing segment is the counter-example.',
    donorId: 'donor-video-2s',
    patchKind: 'remove-gap',
    cases: [
      {
        id: 'phantom-gap',
        title: 'Phantom gap',
        summary: 'Segment 2 is tagged #EXT-X-GAP while its file is present.',
        presetId: 'f2-phantom-gap',
        buildRecipe: () => buildF2Recipe(F2_TARGET),
        signature: fragGapSignature,
        noSignatureNote: null,
        playerIds: ['f2-phantom'],
        patchable: true,
        patchNote: null,
        hypothesis: null,
      },
      {
        id: 'missing-segment',
        title: 'Missing segment (counter-example)',
        summary: 'Segment 2 has no #EXT-X-GAP tag and its file is absent from the output.',
        presetId: 'f2-missing-segment',
        buildRecipe: () => buildF2CounterExampleRecipe(F2_TARGET),
        signature: missingUriSignature,
        noSignatureNote: null,
        playerIds: ['f2-missing'],
        patchable: false,
        patchNote:
          'No candidate patch applies: the playlist has no #EXT-X-GAP tag to remove, because the segment file itself is absent.',
        hypothesis: null,
      },
    ],
  },
  {
    id: 'F3',
    title: 'A/V offset and drift',
    summary: 'The audio track starts a signed offset, plus a drift per segment, away from the video track.',
    donorId: 'donor-av-beat',
    patchKind: 'align-audio',
    cases: [
      {
        id: 'default',
        title: 'F3 A/V offset and drift',
        summary: 'Audio is 100 ms late at segment 0 and drifts 10 ms later with every segment.',
        presetId: 'f3-av-offset-drift',
        buildRecipe: (params) =>
          buildF3Recipe(
            params?.f3?.offset ?? { ...F3_PRESET_OFFSET },
            params?.f3?.drift ?? { ...F3_PRESET_DRIFT },
          ),
        signature: null,
        noSignatureNote:
          'The observable evidence is the audio click onset next to the video flash, and nothing captures an audio onset yet.',
        playerIds: ['f3-ghost'],
        patchable: true,
        patchNote: null,
        hypothesis: null,
      },
    ],
  },
  {
    id: 'F4',
    title: 'EXTINF vs media duration',
    summary:
      'Playlist EXTINF durations disagree with the real media durations, so a cold seek and a warm seek can pick different segments.',
    donorId: 'donor-video-2s',
    patchKind: 'correct-extinf',
    cases: [
      {
        id: 'default',
        title: 'F4 EXTINF vs media duration',
        summary: 'Every EXTINF is 2.0 s while segment 2 holds 3.0 s of media.',
        presetId: 'f4-extinf-divergence',
        buildRecipe: () => buildF4PresetRecipe(),
        signature: null,
        noSignatureNote:
          'The claim is a difference between a cold-seek trial and a warm-seek trial. A single record cannot show it, so the experiment view compares the pair.',
        playerIds: ['f4-cold', 'f4-warm'],
        patchable: true,
        patchNote: null,
        hypothesis: null,
      },
    ],
  },
  {
    id: 'F5',
    title: 'Absorbed jump and version boundary',
    summary:
      'A +30.0 s forward jump is the negative control that a player may absorb. A +2.00 s jump sits on a version-dependent threshold.',
    donorId: 'donor-video-2s',
    patchKind: 'insert-discontinuity',
    cases: [
      {
        id: 'absorbed-30s',
        title: 'Absorbed +30.0 s jump',
        summary: 'Segment starts 0, 32, 34, 36 s with no discontinuity tag.',
        presetId: 'f5-absorbed-jump',
        buildRecipe: () => buildF5AbsorbedJumpRecipe(),
        signature: anyOfSignatures('F5-absorbed', 'a hole or presented-frame jump at the +30.0 s jump', [
          bufferedHoleSignature(2, 32),
          rvfcJumpSignature(2, 32),
        ]),
        noSignatureNote: null,
        playerIds: ['f5-absorbed-1.7.4', 'f5-absorbed-1.6.13'],
        patchable: true,
        patchNote: null,
        hypothesis: null,
      },
      {
        id: 'boundary-2s',
        title: 'Boundary +2.00 s jump',
        summary: 'Segment starts 0, 4, 6, 8 s: the jump equals the segment duration.',
        presetId: 'f5-boundary-jump',
        buildRecipe: () => buildF5BoundaryRecipe(),
        signature: anyOfSignatures('F5-boundary', 'a hole or presented-frame jump at the +2.00 s jump', [
          bufferedHoleSignature(2, 4),
          rvfcJumpSignature(2, 4),
        ]),
        noSignatureNote: null,
        playerIds: ['f5-boundary-1.7.4', 'f5-boundary-1.6.13'],
        patchable: true,
        patchNote: null,
        hypothesis: F5_HYPOTHESIS,
      },
    ],
  },
];

export function isFaultId(value: string): value is FaultId {
  return (FAULT_IDS as readonly string[]).includes(value);
}

/** The descriptor of `id`. Every `FaultId` has one. */
export function getExperiment(id: FaultId): ExperimentDescriptor {
  const found = EXPERIMENTS.find((e) => e.id === id);
  if (found === undefined) throw new RangeError(`no experiment ${id}`);
  return found;
}

/** All players whose records belong to an experiment, across its cases. */
export function experimentPlayerIds(experiment: ExperimentDescriptor): string[] {
  return [...new Set(experiment.cases.flatMap((c) => c.playerIds))];
}

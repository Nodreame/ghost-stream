/**
 * Types of the recipient blind replay (task 17.1; Requirements 22.1, 22.2, 15.6, 16.6).
 *
 * Nothing in this file mentions a Sender_Expectation VALUE. The expectation never appears in a type
 * that reaches a component: it lives in a closure-private sealed holder (`sealed.ts`) and is unsealed
 * by the machine on the transition into `revealing`.
 */
import type {
  DonorIntegrityError,
  FaultExperimentId,
  GhostStreamOutput,
  GraftError,
  HashDecodeError,
  PackAllowlistError,
  PatchDiff,
  TimelineRecipe,
  TypedError,
  UnknownDonorError,
  FailedCheck,
} from '@ghost-stream/core';
import type { AssetNotFound, ManifestInvalid, UnknownAsset } from '../runtime/assets';
import type { TelemetryCollector } from '../telemetry';
import type { RuntimeVersion } from '../telemetry/types';
import type { VirtualFS } from '../virtual-fs';

// ---------------------------------------------------------------------------------------------
// States

/** The four blind-replay states, plus the terminal `error` state of a failed load. */
export type BlindReplayState = 'loading' | 'replaying' | 'revealing' | 'compared' | 'error';

/** The states of the stepper, in order. `error` is not a step. */
export const BLIND_REPLAY_STEPS = ['loading', 'replaying', 'revealing', 'compared'] as const;

export type ReplaySide = 'broken' | 'patched';
export const REPLAY_SIDES: readonly ReplaySide[] = ['broken', 'patched'];

/**
 * `pending`  not finished yet.
 * `ended`    the player reached the end of the stream.
 * `failed`   the player could not play it (the replay driver says why in its own records).
 * `skipped`  there is no stream on this side (no Candidate_Patch applies to the recipe).
 */
export type SideOutcome = 'pending' | 'ended' | 'failed' | 'skipped';

// ---------------------------------------------------------------------------------------------
// Entry and errors

/** Where the recipient opened the session from. Reading the ZIP happens locally. Nothing is uploaded. */
export type RecipientEntry =
  | { readonly kind: 'hash'; readonly hash: string }
  | {
      readonly kind: 'zip';
      readonly fileName: string;
      readonly size: number;
      readonly read: () => Promise<Uint8Array>;
    };

export type PackReadError = TypedError<'PackReadError'> & { readonly message: string };

/** The decoded recipe names a donor the app does not ship. Reuses Core's typed error. */
export type DonorLoadFailure =
  | AssetNotFound
  | ManifestInvalid
  | UnknownAsset
  | UnknownDonorError
  | DonorIntegrityError;

/** The received files do not pass the Media Provenance Report. No playback starts. */
export type ProvenanceFailed = TypedError<'ProvenanceFailed'> & {
  readonly summary: ProvenanceSummary;
  readonly message: string;
};

/** Something threw while the entry was loading. */
export type RecipientLoadFailure = TypedError<'RecipientLoadFailure'> & { readonly message: string };

export type RecipientError =
  | HashDecodeError
  | PackAllowlistError
  | PackReadError
  | DonorLoadFailure
  | GraftError
  | ProvenanceFailed
  | RecipientLoadFailure;

// ---------------------------------------------------------------------------------------------
// Loaded data (public only: recipe, donor-derived output, report summary)

export interface EntryInfo {
  readonly source: 'hash' | 'zip';
  /** The file name of a ZIP, or the trimmed hash of a link. */
  readonly label: string;
  readonly faultExperiment: FaultExperimentId;
  readonly donorId: string;
  readonly segmentCount: number;
}

/** One stream to play: its own virtual file map and entry playlist. */
export interface ReplayStream {
  readonly side: ReplaySide;
  /** Telemetry key of the session that plays this stream. */
  readonly playerId: string;
  readonly vfs: VirtualFS;
  readonly playlistUrl: string;
}

export interface RecipientStreams {
  readonly recipe: TimelineRecipe;
  readonly faultExperiment: FaultExperimentId;
  readonly broken: ReplayStream;
  /** `null` when no Candidate_Patch applies to the recipe (for example the F2 missing-segment case). */
  readonly patched: ReplayStream | null;
  /** Why `patched` is `null`. */
  readonly patchNote: string | null;
  /** Regrafted from the public recipe and donor. Used for structural measurement. */
  readonly brokenOutput: GhostStreamOutput;
  readonly patchedOutput: GhostStreamOutput | null;
  /** The single changed field of the Candidate_Patch, or `null` when none applies. */
  readonly patchDiff: PatchDiff | null;
}

/**
 * `received-pack`        the files of a ZIP were verified against a local regeneration.
 * `regenerated-locally`  a link carries no files, so the output was grafted here and verified.
 */
export type ProvenanceSource = 'received-pack' | 'regenerated-locally';

export interface ProvenanceSummary {
  readonly title: 'Media Provenance Report';
  readonly source: ProvenanceSource;
  readonly overall: 'pass' | 'fail';
  readonly checkCount: number;
  readonly failedCount: number;
  /** File and check names only, never offending text. */
  readonly failures: readonly FailedCheck[];
  /** Whether the patched side equals the output of the single-variable Candidate_Patch. */
  readonly patchedSide: 'matches-candidate-patch' | 'differs-from-candidate-patch' | 'not-applicable';
}

// ---------------------------------------------------------------------------------------------
// View (what React may read)

export interface ReplayStatus {
  /** `true` once the recipient started the replay. */
  readonly started: boolean;
  readonly broken: SideOutcome;
  readonly patched: SideOutcome;
}

/**
 * The machine's public state. There is deliberately no field that can hold the expectation before
 * the `revealing` transition. `revealed` stays `null` through `loading` and `replaying`.
 */
export interface BlindReplayView<Expectation = unknown, Comparison = unknown> {
  readonly state: BlindReplayState;
  /** The state a failed run left, so the stepper can mark the failed step. */
  readonly failedAt: Exclude<BlindReplayState, 'error'> | null;
  readonly error: RecipientError | null;
  readonly entry: EntryInfo | null;
  readonly streams: RecipientStreams | null;
  readonly provenance: ProvenanceSummary | null;
  readonly replay: ReplayStatus;
  /** Set only by the `expectation-revealed` event, which is only legal in `revealing`. */
  readonly revealed: Expectation | null;
  /** Set only by the `comparison-done` event, which is only legal in `revealing`. */
  readonly comparison: Comparison | null;
}

// ---------------------------------------------------------------------------------------------
// Replay driver seam (task 17.2 plugs in here)

export interface RecipientVideos {
  readonly broken: HTMLVideoElement | null;
  readonly patched: HTMLVideoElement | null;
}

/** Machine-level context. No DOM and no telemetry. */
export interface MachineReplayContext {
  readonly streams: RecipientStreams;
  /** Reports that one side is done. A side whose stream is `null` is already `skipped`. */
  reportFinished(side: ReplaySide, outcome: 'ended' | 'failed'): void;
}

/** What the React layer adds: the media elements, the shared collector, and the selected runtime. */
export interface ReplayContext extends MachineReplayContext {
  readonly collector: TelemetryCollector;
  readonly runtime: () => RuntimeVersion;
  readonly videos: () => RecipientVideos;
}

/** Starts both independent sessions. May return a cleanup that destroys them. */
export type ReplayDriver = (context: ReplayContext) => void | (() => void);

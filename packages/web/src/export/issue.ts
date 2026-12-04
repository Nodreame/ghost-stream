/**
 * GitHub Issue input builder (task 16.7; Requirements 17.1 - 17.5, 21.4).
 *
 * Turns what the Workbench recorded into Core's `IssueInput`. It is pure: the same records give the
 * same input. The three evidence layers stay apart, and the fault is only marked as matching its
 * signature when the shared gating helper `decideReproduced` finds it in a `player` or `observable`
 * record of this experiment's own players and the chosen runtime. A `structural` finding, a stimulus
 * or a layer-status note can never set `matchesFaultSignature`.
 *
 * Text written here is fixed vocabulary plus numbers. Loader diagnostics, which can name files, are
 * reduced to their category. Core redacts URLs and file names again as a second guard.
 */
import { encodeRecipe } from '@ghost-stream/core';
import type {
  FaultExperimentId,
  IssueEvidenceItem,
  IssueHlsVersion,
  IssueInput,
  IssueTraceSample,
  PatchDiff,
  TimelineRecipe,
} from '@ghost-stream/core';
import type { StructuralFinding } from '../experiments/model';
import { RUNTIME_ORDER } from '../experiments/catalog';
import { decideReproduced } from '../telemetry/signatures';
import type { FaultSignature } from '../telemetry/signatures';
import { NON_EVIDENCE_KINDS } from '../telemetry/types';
import type { EvidenceRecord, RuntimeVersion, TelemetryRecord, TimeRangeTuple } from '../telemetry/types';

/** The most trace samples one issue carries. Longer traces are thinned at an even stride. */
export const MAX_TRACE_SAMPLES = 40;
/** The most matching records listed one by one. */
export const MAX_MATCHING_EVIDENCE_ITEMS = 5;

/** Relative reference used as the recipe link when the recipe does not fit a URL hash. */
export const RECIPE_FILE_LINK = 'repro-pack/recipe.json';

/**
 * What the Workbench's players were configured with, as far as it is known: the in-memory virtual
 * loader replaces the default network loader, and every other option is the `hls.js` default.
 */
export const ISSUE_PLAYER_CONFIG: Readonly<Record<string, unknown>> = {
  loader: 'in-memory virtual loader, no network',
  otherOptions: 'hls.js defaults',
};

/** `#<code>` for a recipe that fits a URL hash, else the relative reference to `recipe.json` in the pack. */
export function recipeLinkFor(recipe: TimelineRecipe): string {
  const encoded = encodeRecipe(recipe);
  switch (encoded.kind) {
    case 'preset':
      return `#${encoded.code}`;
    case 'self-contained':
      return `#${encoded.hash}`;
    default:
      return RECIPE_FILE_LINK;
  }
}

/** `Chrome 126` from a user agent string (major version only), or `undefined` when it is not recognised. */
export function describeBrowser(userAgent: string | null | undefined): string | undefined {
  if (userAgent === null || userAgent === undefined) return undefined;
  const edge = /\bEdg\/(\d+)/.exec(userAgent);
  if (edge !== null) return `Edge ${edge[1]}`;
  const firefox = /\bFirefox\/(\d+)/.exec(userAgent);
  if (firefox !== null) return `Firefox ${firefox[1]}`;
  const chrome = /\bChrome\/(\d+)/.exec(userAgent);
  if (chrome !== null) return `Chrome ${chrome[1]}`;
  const safari = /\bVersion\/(\d+)[^]*\bSafari\//.exec(userAgent);
  if (safari !== null) return `Safari ${safari[1]}`;
  return undefined;
}

const isEvidenceRecord = (record: TelemetryRecord): record is EvidenceRecord =>
  record.layer !== 'structural' && !NON_EVIDENCE_KINDS.has(record.kind);

const sec = (n: number | null): string => (n === null || !Number.isFinite(n) ? 'n/a' : `${n.toFixed(3)} s`);

const rangesText = (ranges: readonly TimeRangeTuple[]): string =>
  ranges.length === 0 ? 'none' : ranges.map(([s, e]) => `${s.toFixed(2)}-${e.toFixed(2)}`).join(', ');

const SAFE_WORD = /^[A-Za-z][A-Za-z0-9]{0,40}$/;
const safeWord = (value: unknown): string | null => (typeof value === 'string' && SAFE_WORD.test(value) ? value : null);

/** One recorded evidence record as a short line of fixed vocabulary and numbers. */
export function describeRecord(record: EvidenceRecord): string {
  switch (record.kind) {
    case 'rvfc':
      return `presented frame mediaTime ${sec(record.mediaTime)}`;
    case 'audio-onset':
      return `audio onset at mediaTime ${sec(record.mediaTime)}`;
    case 'waiting':
      return `waiting event with the playhead at ${sec(record.currentTime)}`;
    case 'buffered':
      return record.holes.length === 0
        ? `buffered ${rangesText(record.ranges)}, no hole`
        : `buffered ${rangesText(record.ranges)}, hole ${rangesText(record.holes)}`;
    case 'timestampOffset':
      return `${safeWord(record.track) ?? 'track'} timestampOffset ${sec(record.value)}`;
    case 'hls-event': {
      const details = safeWord(record.summary['details']);
      return `hls.js event ${safeWord(record.name) ?? 'unknown'}${details === null ? '' : ` (${details})`}`;
    }
    case 'loader-error':
      return /missing URI/i.test(record.diagnostic)
        ? 'local loader error: missing URI'
        : 'local loader error';
    case 'media-event':
      return `media element event ${safeWord(record.name) ?? 'unknown'} at ${sec(record.currentTime)}`;
    case 'layer-status':
    case 'stimulus':
      // Context records, never evidence (`isEvidenceRecord` filters them); described for completeness.
      return `${record.kind} note`;
  }
}

/** Replaces segment file names (`s2.m4s`) with `segment 2`, so structural text carries no file name. */
const withoutFileNames = (text: string): string => text.replace(/\bs(\d+)\.m4s\b/g, 'segment $1');

function structuralEvidence(findings: readonly StructuralFinding[]): IssueEvidenceItem[] {
  return findings.map((f) => ({
    layer: 'structural' as const,
    text: withoutFileNames(`${f.title}: ${f.value}${f.detail === null ? '' : ` (${f.detail})`}`),
  }));
}

/** The runtime with evidence records (newest first), else `preferred`, else the newest pinned runtime. */
export function chooseRuntime(
  records: readonly TelemetryRecord[],
  playerIds: readonly string[],
  preferred?: RuntimeVersion,
): RuntimeVersion {
  for (const runtime of RUNTIME_ORDER) {
    if (records.some((r) => r.runtimeVersion === runtime && playerIds.includes(r.playerId) && isEvidenceRecord(r))) {
      return runtime;
    }
  }
  return preferred ?? RUNTIME_ORDER[0];
}

/** `count` indices of `length` items at an even stride, always including the first and last. */
function thinIndices(length: number, count: number): number[] {
  if (length <= count) return Array.from({ length }, (_, i) => i);
  return Array.from({ length: count }, (_, i) => Math.round((i * (length - 1)) / (count - 1)));
}

/**
 * One sample per presented frame of the scoped records, with the `buffered` ranges last sampled for
 * the same player before it. Empty when no frame was presented.
 */
export function buildTrace(scoped: readonly TelemetryRecord[]): IssueTraceSample[] {
  const lastBuffered = new Map<string, readonly TimeRangeTuple[]>();
  const samples: IssueTraceSample[] = [];
  for (const record of scoped) {
    if (record.kind === 'buffered') lastBuffered.set(record.playerId, record.ranges);
    else if (record.kind === 'rvfc') {
      const sample: IssueTraceSample = {
        mediaTime: record.mediaTime,
        buffered: (lastBuffered.get(record.playerId) ?? []).map(([s, e]) => [s, e] as const),
      };
      samples.push(
        Number.isFinite(record.presentationTime) ? { ...sample, presentationTime: record.presentationTime } : sample,
      );
    }
  }
  return thinIndices(samples.length, MAX_TRACE_SAMPLES).map((i) => samples[i]!);
}

export interface IssueBuildInput {
  readonly fault: FaultExperimentId;
  readonly recipe: TimelineRecipe;
  /** Core's diff of the single-variable Candidate_Patch. */
  readonly patchDiff: PatchDiff;
  readonly findings: readonly StructuralFinding[];
  /** Everything the shared collector recorded. Filtered here to the case's own players. */
  readonly records: readonly TelemetryRecord[];
  /** The case's fault signature, or `null` when no honest signature exists (then nothing can match). */
  readonly signature: FaultSignature | null;
  readonly playerIds: readonly string[];
  /** Runtime to describe when no record decides it. */
  readonly preferredRuntime?: RuntimeVersion;
  readonly browser?: string | undefined;
}

export interface IssueBuild {
  readonly input: IssueInput;
  readonly hlsVersion: IssueHlsVersion;
  /** `true` when a `player` or `observable` record matched the signature on `hlsVersion`. */
  readonly observed: boolean;
}

/** Builds Core's `IssueInput` from the recorded telemetry, the runtime in effect, and the patch diff. */
export function buildIssueInput(input: IssueBuildInput): IssueBuild {
  const hlsVersion = chooseRuntime(input.records, input.playerIds, input.preferredRuntime);
  const scoped = input.records.filter((r) => r.runtimeVersion === hlsVersion && input.playerIds.includes(r.playerId));

  const decision =
    input.signature === null
      ? ({ reproduced: false } as const)
      : decideReproduced(scoped, input.signature, { runtimeVersion: hlsVersion });
  const matching: readonly EvidenceRecord[] = decision.reproduced ? decision.evidence : [];

  const evidence: IssueEvidenceItem[] = structuralEvidence(input.findings);
  for (const record of matching.slice(0, MAX_MATCHING_EVIDENCE_ITEMS)) {
    evidence.push({
      layer: record.layer,
      text: `${describeRecord(record)} (player ${record.playerId}, hls.js ${hlsVersion})`,
      matchesFaultSignature: true,
    });
  }

  // Everything else that was recorded is listed per layer, as not matching.
  const rest = scoped.filter(isEvidenceRecord).filter((r) => !matching.includes(r));
  const reason =
    input.signature === null ? 'no fault signature is defined for this experiment' : 'did not match the fault signature';
  for (const layer of ['player', 'observable'] as const) {
    const count = rest.filter((r) => r.layer === layer).length;
    if (count > 0) {
      evidence.push({
        layer,
        text: `${count} further ${layer} record${count === 1 ? '' : 's'} on hls.js ${hlsVersion}: ${reason}`,
        matchesFaultSignature: false,
      });
    }
  }

  return {
    hlsVersion,
    observed: matching.length > 0,
    input: {
      faultExperiment: input.fault,
      hlsVersion,
      playerConfig: { ...ISSUE_PLAYER_CONFIG },
      recipeLink: recipeLinkFor(input.recipe),
      evidence,
      trace: buildTrace(scoped),
      candidatePatchDiff: input.patchDiff,
      ...(input.browser === undefined ? {} : { browser: input.browser }),
    },
  };
}

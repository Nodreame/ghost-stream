/**
 * Recipient entry (task 17.1; Requirements 22.1, 15.6, 16.6; Architecture Invariants 1, 2 and 4).
 *
 * `loadRecipientEntry` decodes a URL hash (`decodeHash`) or extracts a ZIP (`extractPack`), then
 * regrafts the Ghost_Stream_Output locally from the public recipe and the public donor, and checks the
 * result with `verifyProvenance`. It returns the data the replay needs and a producer for the sealed
 * expectation. It never returns the expectation itself.
 *
 *  - A decode or extraction error returns at once. No donor is loaded and no stream is built.
 *  - The ZIP's `senderExpectation` is read into a closure (`packExpectationProducer`) and goes no
 *    further. The `ExtractedPack` object is not returned, so nothing of it is reachable.
 *  - No `fetch` and no `XMLHttpRequest`: the donors come from bundled assets and the ZIP is read
 *    through `File.arrayBuffer()` by the caller-supplied `read`.
 *
 * Link entries: a hash carries no files and no Sender_Expectation. The Ghost_Stream_Output is
 * regrafted here, and the sealed expectation is the structural prediction derived from the recipe.
 */
import { applyCandidatePatch, decodeHash, extractPack, graftGhostStream, isTypedError } from '@ghost-stream/core';
import type { DonorTemplate, GhostStreamOutput, PatchDiff, PatchError, TimelineRecipe } from '@ghost-stream/core';
import type { DonorId, DonorLoadError, DonorTemplates } from '../app-data/donors';
import { packExpectationProducer, recipePredictionProducer } from './expectation-source';
import { summarizeProvenance } from './provenance';
import type { ExpectationProducer } from './sealed';
import { buildReplayStream } from './streams';
import type { StreamFiles } from './streams';
import type {
  EntryInfo,
  ProvenanceSummary,
  RecipientEntry,
  RecipientError,
  RecipientStreams,
} from './types';

export interface LoadDeps {
  /** Loads the public donors. Default in the UI: `loadDonorTemplates`. */
  readonly loadDonors: () => Promise<DonorTemplates | DonorLoadError>;
}

export type LoadOutcome =
  | {
      readonly ok: true;
      readonly entry: EntryInfo;
      readonly streams: RecipientStreams;
      readonly provenance: ProvenanceSummary;
      /** Called only by the sealed holder at the reveal transition. */
      readonly expectationSource: ExpectationProducer;
    }
  | { readonly ok: false; readonly error: RecipientError };

const fail = (error: RecipientError): LoadOutcome => ({ ok: false, error });

const trimHash = (hash: string): string => (hash.length > 64 ? `${hash.slice(0, 64)}…` : hash);

/** What a ZIP adds on top of the recipe: its own playable files and its launcher. */
interface ReceivedFiles {
  readonly broken: StreamFiles;
  readonly patched: StreamFiles;
  readonly launcherHtml: string;
}

export async function loadRecipientEntry(entry: RecipientEntry, deps: LoadDeps): Promise<LoadOutcome> {
  if (entry.kind === 'hash') {
    const decoded = decodeHash(entry.hash);
    if (isTypedError(decoded)) return fail(decoded as RecipientError);
    const donors = await deps.loadDonors();
    if (isTypedError(donors)) return fail(donors as RecipientError);
    return prepare({
      recipe: decoded as TimelineRecipe,
      donors: donors as DonorTemplates,
      label: trimHash(entry.hash),
      source: 'hash',
      received: null,
      expectation: null,
    });
  }

  let bytes: Uint8Array;
  try {
    bytes = await entry.read();
  } catch (cause) {
    return fail({
      kind: 'PackReadError',
      message: cause instanceof Error ? cause.message : 'the file could not be read',
    });
  }
  const extracted = extractPack(bytes);
  if (isTypedError(extracted)) return fail(extracted as RecipientError);
  // Everything the replay needs is copied out here. The sender expectation goes into the sealed
  // producer and the rest of the extracted pack is dropped.
  const pack = extracted as Exclude<typeof extracted, { kind: string }>;
  const storedExpectation = pack.senderExpectation;
  const donors = await deps.loadDonors();
  if (isTypedError(donors)) return fail(donors as RecipientError);
  return prepare({
    recipe: pack.recipe,
    donors: donors as DonorTemplates,
    label: entry.fileName,
    source: 'zip',
    received: { broken: pack.brokenFiles, patched: pack.patchedFiles, launcherHtml: pack.launcherHtml },
    expectation: packExpectationProducer(storedExpectation),
  });
}

interface PrepareInput {
  readonly recipe: TimelineRecipe;
  readonly donors: DonorTemplates;
  readonly label: string;
  readonly source: 'hash' | 'zip';
  readonly received: ReceivedFiles | null;
  /** `null` for a link: the prediction is rebuilt from the recipe. */
  readonly expectation: ExpectationProducer | null;
}

function prepare(input: PrepareInput): LoadOutcome {
  const { recipe, donors, received } = input;
  const donor: DonorTemplate | undefined = donors.byId[recipe.donorId as DonorId];
  if (donor === undefined) return fail({ kind: 'UnknownDonorError', donorId: recipe.donorId });

  const brokenOutput = graftGhostStream(recipe, donor);
  if (isTypedError(brokenOutput)) return fail(brokenOutput as RecipientError);
  const broken = brokenOutput as GhostStreamOutput;

  const patch = applyCandidatePatch(broken, recipe.faultExperiment);
  const patchError: PatchError | null = isTypedError(patch) ? (patch as PatchError) : null;
  const patchedOutput: GhostStreamOutput | null = patchError === null ? (patch as { output: GhostStreamOutput }).output : null;
  const patchDiff: PatchDiff | null = patchError === null ? (patch as { diff: PatchDiff }).diff : null;

  // What is played: the received files of a ZIP, or the local regeneration of a link.
  const brokenFiles: StreamFiles = received === null ? broken : received.broken;
  const patchedFiles: StreamFiles | null = patchedOutput === null ? null : received === null ? patchedOutput : received.patched;

  const provenance = summarizeProvenance({
    recipe,
    donor,
    source: received === null ? 'regenerated-locally' : 'received-pack',
    brokenFiles,
    ...(received !== null ? { launcherHtml: received.launcherHtml } : {}),
    patchedFiles,
    expectedPatched: patchedOutput,
  });
  if (provenance.overall === 'fail') {
    return fail({
      kind: 'ProvenanceFailed',
      summary: provenance,
      message: 'The received files do not pass the Media Provenance Report. Playback will not start.',
    });
  }

  const streams: RecipientStreams = {
    recipe,
    faultExperiment: recipe.faultExperiment,
    broken: buildReplayStream('broken', brokenFiles),
    patched: patchedFiles === null ? null : buildReplayStream('patched', patchedFiles),
    patchNote: patchError === null ? null : patchError.message,
    brokenOutput: broken,
    patchedOutput,
    patchDiff,
  };
  return {
    ok: true,
    entry: {
      source: input.source,
      label: input.label,
      faultExperiment: recipe.faultExperiment,
      donorId: recipe.donorId,
      segmentCount: recipe.segments.length,
    },
    streams,
    provenance,
    expectationSource: input.expectation ?? recipePredictionProducer(recipe, broken),
  };
}

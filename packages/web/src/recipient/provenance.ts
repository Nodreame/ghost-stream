/**
 * Media Provenance summary of the received (or locally regrafted) files (task 17.1; Requirements
 * 16.6, 22.1).
 *
 * The broken side goes through Core `verifyProvenance`, with the pack's `launcher.html` for a ZIP.
 * The patched side cannot be verified by regeneration from the broken recipe, because its playlist
 * differs on purpose. It is compared byte-for-byte with the output of the single-variable
 * Candidate_Patch applied to the regrafted broken stream.
 *
 * Wording: this is a Media Provenance Report, and the UI makes no claim beyond what the checks cover.
 */
import { MEDIA_PROVENANCE_REPORT_TITLE, verifyProvenance } from '@ghost-stream/core';
import type { DonorTemplate, GhostStreamOutput, TimelineRecipe } from '@ghost-stream/core';
import { sameFiles } from './streams';
import type { StreamFiles } from './streams';
import type { ProvenanceSource, ProvenanceSummary } from './types';

export interface SummarizeInput {
  readonly recipe: TimelineRecipe;
  readonly donor: DonorTemplate;
  readonly source: ProvenanceSource;
  /** The files the recipient will play on the broken side. */
  readonly brokenFiles: StreamFiles;
  /** `launcher.html` of a received pack. */
  readonly launcherHtml?: string;
  /** The files of the received patched side, when a Candidate_Patch applies. */
  readonly patchedFiles: StreamFiles | null;
  /** The locally patched output, when a Candidate_Patch applies. */
  readonly expectedPatched: GhostStreamOutput | null;
}

export function summarizeProvenance(input: SummarizeInput): ProvenanceSummary {
  const report = verifyProvenance(input.brokenFiles, input.recipe, input.donor, {
    ...(input.launcherHtml !== undefined ? { launcherHtml: input.launcherHtml, launcherSide: 'broken' as const } : {}),
  });
  let patchedSide: ProvenanceSummary['patchedSide'] = 'not-applicable';
  if (input.patchedFiles !== null && input.expectedPatched !== null) {
    patchedSide = sameFiles(input.patchedFiles, input.expectedPatched)
      ? 'matches-candidate-patch'
      : 'differs-from-candidate-patch';
  }
  const failedCount = report.failures.length;
  const overall = report.overall === 'pass' && patchedSide !== 'differs-from-candidate-patch' ? 'pass' : 'fail';
  return {
    title: MEDIA_PROVENANCE_REPORT_TITLE,
    source: input.source,
    overall,
    checkCount: report.checks.length,
    failedCount,
    failures: report.failures,
    patchedSide,
  };
}

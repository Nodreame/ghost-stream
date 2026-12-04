/**
 * Media Provenance Report summary (task 17.1; Requirements 16.6, 22.1). Shows pass or fail of the
 * received files and which checks failed (file and check names only). The wording stays "Media
 * Provenance Report", and the panel makes no claim beyond what the checks cover.
 */
import { EvidenceTag } from '../ui/evidence-legend';
import type { ProvenanceSummary } from './types';
import './recipient.css';

const SOURCE_TEXT: Readonly<Record<ProvenanceSummary['source'], string>> = {
  'received-pack': 'received files compared with a local regeneration from the recipe and the public donor',
  'regenerated-locally': 'a link carries no files, so the stream was regrafted here and compared with the public donor manifest',
};

const PATCH_TEXT: Readonly<Record<ProvenanceSummary['patchedSide'], string>> = {
  'matches-candidate-patch': 'patched side equals the single-variable Candidate_Patch of the broken side',
  'differs-from-candidate-patch': 'patched side differs from the single-variable Candidate_Patch',
  'not-applicable': 'no Candidate_Patch applies to this recipe',
};

export function ProvenancePanel(props: { readonly summary: ProvenanceSummary | null }) {
  const { summary } = props;
  return (
    <section aria-labelledby="provenance-title" className="rc-panel" data-testid="provenance-panel" data-overall={summary?.overall ?? 'pending'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="provenance-title" className="card-title">
          Media Provenance Report
        </h3>
        <EvidenceTag layer="structural" />
      </div>
      {summary === null ? (
        <p className="telemetry" data-testid="provenance-status">
          Verifying the files…
        </p>
      ) : (
        <>
          <p className="telemetry" data-testid="provenance-status">
            Media Provenance Report: <b data-testid="provenance-overall">{summary.overall}</b> · {summary.checkCount - summary.failedCount}/
            {summary.checkCount} checks passed
          </p>
          <p className="telemetry m-0">{SOURCE_TEXT[summary.source]}</p>
          <p className="telemetry m-0" data-testid="provenance-patched">
            {PATCH_TEXT[summary.patchedSide]}
          </p>
          {summary.failures.length > 0 ? (
            <ul className="telemetry m-0 list-none p-0" data-testid="provenance-failures">
              {summary.failures.map((f) => (
                <li key={`${f.file}:${f.check}`}>
                  failed · {f.file} · {f.check}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="telemetry m-0 text-ink-faint" data-testid="provenance-statement">
            The report lists what the files contain. The timing values of the recipe are disclosed publicly.
          </p>
        </>
      )}
    </section>
  );
}

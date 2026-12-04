/**
 * Donor manifest verification (task 22.4; Requirement 31.8, Architecture Invariant 1 and 5).
 *
 * Recomputes the SHA-256 of the already-loaded public donor (init segment and each segment's `mdat`
 * payload) and sets it next to the value the public manifest lists. Everything is computed in memory
 * from the donor templates the page loaded at startup. This is `structural` provenance evidence about
 * the public donor. It says nothing about playback, and it is not a cryptographic proof against timing
 * side channels.
 */
import { useMemo } from 'react';
import { sha256Hex } from '@ghost-stream/core';
import type { DonorManifestEntry, DonorTemplate } from '@ghost-stream/core';
import { EvidenceTag } from './evidence-legend';
import { mdatPayloadSha256 } from './mdat-sha';

export interface DonorSegmentCheck {
  readonly file: string;
  readonly actual: string | null;
  readonly expected: string;
  readonly match: boolean;
}

export interface DonorCheck {
  readonly donorId: string;
  readonly init: { readonly actual: string; readonly expected: string; readonly match: boolean };
  readonly segments: readonly DonorSegmentCheck[];
  readonly allMatch: boolean;
}

/** Pure: recompute the donor hashes and compare them with the manifest entry. */
export function checkDonorAgainstManifest(donor: DonorTemplate, entry: DonorManifestEntry): DonorCheck {
  const initActual = sha256Hex(donor.initBytes);
  const init = { actual: initActual, expected: entry.initSha256, match: initActual === entry.initSha256 };
  const segments = entry.segments.map((meta, i): DonorSegmentCheck => {
    const bytes = donor.segments[i];
    const actual = bytes === undefined ? null : mdatPayloadSha256(bytes);
    return { file: meta.file, actual, expected: meta.mdatSha256, match: actual !== null && actual === meta.mdatSha256 };
  });
  const allMatch = init.match && segments.length === donor.segments.length && segments.every((s) => s.match);
  return { donorId: donor.id, init, segments, allMatch };
}

const short = (hex: string | null): string => (hex === null ? 'unreadable' : `${hex.slice(0, 16)}…${hex.slice(-8)}`);

export function DonorManifestCard(props: { readonly donor: DonorTemplate | null; readonly entry: DonorManifestEntry | null }) {
  const { donor, entry } = props;
  const check = useMemo(() => (donor !== null && entry !== undefined && entry !== null ? checkDonorAgainstManifest(donor, entry) : null), [donor, entry]);
  return (
    <article className="exp-card" aria-label="Donor manifest verification" data-testid="donor-manifest" data-state={check === null ? 'waiting' : check.allMatch ? 'match' : 'mismatch'}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="card-title">Donor SHA-256 manifest check</h3>
        <EvidenceTag layer="structural" />
      </header>
      {check === null ? (
        <p className="telemetry m-0 mt-2" role="status" data-testid="donor-manifest-waiting">
          The public donors are not loaded yet.
        </p>
      ) : (
        <>
          <p className="m-0 mt-2 text-xs text-ink-dim" data-testid="donor-manifest-summary">
            Public donor <b className="text-ink" data-testid="donor-manifest-id">{check.donorId}</b>: the init segment and each mdat payload
            hash to the values in the public manifest ({check.allMatch ? 'all match' : 'mismatch found'}). A structural provenance
            check, not a playback claim.
          </p>
          <table className="prov-table mt-2" data-testid="donor-manifest-table">
            <caption className="sr-only">Recomputed donor hashes against the public manifest</caption>
            <thead>
              <tr>
                <th scope="col">Part</th>
                <th scope="col">Recomputed SHA-256</th>
                <th scope="col">Manifest</th>
              </tr>
            </thead>
            <tbody>
              <tr data-testid="donor-init-row" data-match={check.init.match}>
                <th scope="row">init.mp4</th>
                <td className="prov-hash" title={check.init.actual}>
                  {short(check.init.actual)}
                </td>
                <td className="prov-match" data-match={check.init.match}>
                  {check.init.match ? 'match' : 'mismatch'}
                </td>
              </tr>
              {check.segments.map((s) => (
                <tr key={s.file} data-testid={`donor-seg-${s.file}`} data-match={s.match}>
                  <th scope="row">{s.file} mdat</th>
                  <td className="prov-hash" title={s.actual ?? undefined}>
                    {short(s.actual)}
                  </td>
                  <td className="prov-match" data-match={s.match}>
                    {s.match ? 'match' : 'mismatch'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </article>
  );
}

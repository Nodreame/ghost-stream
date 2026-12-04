/**
 * Evidence layer legend (task 16.1; Architecture Invariant 2). Every claim in the UI and in reports
 * carries one of these three tags.
 */
import type { EvidenceLayer } from '../telemetry/types';

export const EVIDENCE_LAYER_INFO: Readonly<Record<EvidenceLayer, { label: string; description: string }>> = {
  structural: {
    label: 'structural',
    description: 'Container and playlist facts: tfdt, trun durations, EXTINF, tags.',
  },
  player: {
    label: 'player',
    description: 'hls.js events, buffered ranges, timestampOffset.',
  },
  observable: {
    label: 'observable',
    description: 'What the viewer sees and hears: requestVideoFrameCallback mediaTime, audio beat onset.',
  },
};

const ORDER = ['structural', 'player', 'observable'] as const satisfies readonly EvidenceLayer[];

/** One colored layer tag. */
export function EvidenceTag({ layer, testId }: { readonly layer: EvidenceLayer; readonly testId?: string }) {
  return (
    <span className="ev-tag" data-layer={layer} data-testid={testId}>
      {EVIDENCE_LAYER_INFO[layer].label}
    </span>
  );
}

export function EvidenceLegend() {
  return (
    <section aria-label="Evidence layers" data-testid="evidence-legend" className="flex flex-col gap-2">
      <h2 className="section-title">Three evidence layers</h2>
      <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-3">
        {ORDER.map((layer) => (
          <li key={layer} className="flex flex-col gap-1">
            <EvidenceTag layer={layer} testId={`legend-tag-${layer}`} />
            <span className="text-xs leading-snug text-ink-dim">{EVIDENCE_LAYER_INFO[layer].description}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

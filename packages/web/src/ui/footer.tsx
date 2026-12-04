/**
 * Footer with the honesty statement (task 16.1). The wording is fixed so later pages can reuse it.
 */
import { EvidenceLegend } from './evidence-legend';

export const PROVENANCE_STATEMENT =
  'Media Provenance Report — not a cryptographic proof against timing side channels.';

export function Footer() {
  return (
    <footer data-testid="footer" className="footer-panel mx-auto mt-8 max-w-7xl px-6 pb-10 pt-6">
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <EvidenceLegend />
        <section aria-label="Honesty statement" className="flex flex-col gap-2">
          <h2 className="section-title">What this proves</h2>
          <p className="text-xs leading-snug text-ink-dim" data-testid="provenance-statement">
            {PROVENANCE_STATEMENT}
          </p>
          <p className="text-xs leading-snug text-ink-dim">
            A fault counts as reproduced only when it was observed in real playback. Otherwise it is shown as
            structurally present, not observed.
          </p>
        </section>
      </div>
    </footer>
  );
}

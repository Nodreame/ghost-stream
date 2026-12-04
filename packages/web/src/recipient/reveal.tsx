/**
 * Reveal panel (task 17.2; Requirements 22.4, 22.5, 22.6, 22.7, 21.4; Architecture Invariant 2).
 *
 * Rendered by `RecipientView` only in `revealing` and `compared`, through its `reveal` prop. It shows:
 *  - the first divergence (layer tag, runtime version, time), or the statement that the observations
 *    match the expectation for the measured layers, with every layer that was not measured listed;
 *  - the sender expectation by layer next to what this recipient measured;
 *  - the REPRODUCED label, or `structurally present, not observed`, from `decideReproduced` over
 *    `player` and `observable` records only;
 *  - the single-variable Candidate_Patch diff next to the measured difference between the runs.
 *
 * Nothing here decides a result. Every value was computed by `reveal-compare.ts` from the Comparator
 * and from collector records of the recipient's own sessions.
 */
import type { ComparedItem, ComparisonResult, LayerReport } from '../comparator';
import { NOT_OBSERVED_LABEL } from '../telemetry';
import { EvidenceTag } from '../ui/evidence-legend';
import type { PatchDiff } from '@ghost-stream/core';
import type { RevealPanelProps } from './view';
import { MSE_UNSUPPORTED_REPLAY_MESSAGE } from './replay-report';
import type { ReplayReport, SideReport } from './replay-report';
import { asRecipientComparison } from './reveal-compare';
import type { RecipientComparison } from './reveal-compare';
import { holesSummary, stepSummary } from './reveal-measure';
import type { SideMeasurement } from './reveal-measure';
import './recipient.css';
const ms = (n: number): string => `${Number(n.toFixed(1))} ms`;
const runtimeText = (rv: string | null): string => (rv === null ? 'no runtime' : `hls.js ${rv}`);
const formatValue = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
const ORIGIN_TEXT: Readonly<Record<'hash' | 'zip', string>> = {
  hash: 'Structural prediction derived from the recipe (a link carries no sender observations).',
  zip: 'Expectation stored in the received pack.',
};
function sideNote(label: string, side: SideReport | null): string | null {
  if (side === null) return null;
  switch (side.reason) {
    case 'ended':
    case 'skipped':
      return null;
    case 'timed-out':
      return `${label} run timed out: ${side.detail ?? 'the stream did not end'}. The records up to that point are compared.`;
    case 'fatal-error':
      return `${label} run stopped with a fatal hls.js error (${side.detail ?? 'unknown'}).`;
    case 'media-source-unsupported':
      return null;
    case 'runtime-load-failed':
      return `${label} run did not start: the pinned hls.js runtime could not be loaded (${side.detail ?? 'unknown'}).`;
    case 'session-failed':
      return `${label} run did not start (${side.detail ?? 'session failed'}).`;
  }
}
export function ReplayNotes({ replay }: { readonly replay: ReplayReport }) {
  const notes: string[] = [];
  if (replay.mse === 'unsupported') notes.push(MSE_UNSUPPORTED_REPLAY_MESSAGE);
  const broken = sideNote('Broken', replay.broken);
  const patched = sideNote('Patched', replay.patched);
  if (broken !== null) notes.push(broken);
  if (patched !== null) notes.push(patched);
  if (notes.length === 0) return null;
  return (
    <ul className="rc-notes telemetry m-0 list-none p-0" data-testid="reveal-replay-notes" role="note">
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}
function Verdict({ result }: { readonly result: ComparisonResult }) {
  const first = result.firstDivergence;
  if (first !== null) {
    return (
      <div className="rc-verdict" role="status" data-testid="reveal-verdict" data-outcome="divergence" data-layer={first.layer}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="eyebrow" style={{ color: 'var(--color-crimson)' }}>
            First divergence
          </span>
          <EvidenceTag layer={first.layer} testId="divergence-layer" />
          <span className="telemetry" data-testid="divergence-runtime">
            {runtimeText(first.runtimeVersion)}
          </span>
          <span className="telemetry" data-testid="divergence-time">
            t={ms(first.timeMs)}
            {first.timeBasis === 'end-of-observation' ? ' (end of observation)' : ''}
          </span>
        </div>
        <p className="m-0" data-testid="divergence-expected">
          Expected: {first.expected}
        </p>
        <p className="m-0" data-testid="divergence-observed">
          Observed: {first.observed}
        </p>
        <p className="telemetry m-0" data-testid="reveal-statement">
          {result.statement}
        </p>
      </div>
    );
  }
  return (
    <div
      className="rc-verdict"
      role="status"
      data-testid="reveal-verdict"
      data-outcome={result.outcome.kind === 'match' ? 'match' : 'not-measured'}
    >
      <span className="eyebrow" style={{ color: result.outcome.kind === 'match' ? 'var(--color-emerald-patch)' : 'var(--color-ink-dim)' }}>
        {result.outcome.kind === 'match' ? 'Observations match' : 'Nothing to compare'}
      </span>
      <p className="m-0" data-testid="reveal-statement">
        {result.statement}
      </p>
    </div>
  );
}
function ReproducedLine({ result }: { readonly result: ComparisonResult }) {
  const { signatureId, byRuntime } = result.reproduced;
  return (
    <div className="rc-panel" data-testid="reveal-reproduced">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="eyebrow m-0">Reproduced?</h4>
        <EvidenceTag layer="player" />
        <EvidenceTag layer="observable" />
      </div>
      {signatureId === null ? (
        <p className="telemetry m-0" data-testid="reproduced-none">
          The expectation names no player or observable signal, so no reproduced label applies. {NOT_OBSERVED_LABEL}.
        </p>
      ) : byRuntime.length === 0 ? (
        <p className="telemetry m-0" data-testid="reproduced-label" data-reproduced="false">
          {NOT_OBSERVED_LABEL} (no player or observable record was taken).
        </p>
      ) : (
        byRuntime.map(({ runtimeVersion, decision }) =>
          decision.reproduced ? (
            <p key={runtimeVersion} className="telemetry m-0" data-testid="reproduced-label" data-reproduced="true" data-runtime={runtimeVersion}>
              <b style={{ color: 'var(--color-crimson)' }}>REPRODUCED</b> · hls.js {runtimeVersion} · {decision.evidence.length} real{' '}
              {decision.evidence[0]?.layer ?? 'player'} record{decision.evidence.length === 1 ? '' : 's'}, first at t={ms(decision.evidence[0]?.t ?? 0)}
            </p>
          ) : (
            <p key={runtimeVersion} className="telemetry m-0" data-testid="reproduced-label" data-reproduced="false" data-runtime={runtimeVersion}>
              hls.js {runtimeVersion} · {decision.label}
            </p>
          ),
        )
      )}
    </div>
  );
}
function ItemRow({ item }: { readonly item: ComparedItem }) {
  return (
    <li className="rc-item" data-outcome={item.outcome} data-testid={`item-${item.layer}-${item.itemType}`}>
      <span className="rc-item-outcome">{item.outcome === 'not-measured' ? 'not measured' : item.outcome}</span>
      <span className="grid gap-0.5">
        <span>
          <span className="text-ink-dim">expected</span> {item.expected}
        </span>
        <span>
          <span className="text-ink-dim">measured</span> {item.observed ?? 'not measured'}
          {item.runtimeVersion !== null ? ` · ${runtimeText(item.runtimeVersion)}` : ''}
          {item.timeMs !== null ? ` · t=${ms(item.timeMs)}` : ''}
        </span>
        {item.reason !== undefined ? <span className="text-ink-faint">{item.reason}</span> : null}
      </span>
    </li>
  );
}
const STATUS_TEXT: Readonly<Record<LayerReport['status'], string>> = {
  matched: 'matched',
  diverged: 'diverged',
  'not-measured': 'not measured',
  'no-expectation': 'no expectation for this layer',
};
function LayerCard({ report }: { readonly report: LayerReport }) {
  return (
    <section className="rc-layer" data-testid={`reveal-layer-${report.layer}`} data-status={report.status} aria-label={`${report.layer} layer`}>
      <div className="flex flex-wrap items-center gap-2">
        <EvidenceTag layer={report.layer} />
        <span className="telemetry" data-testid={`reveal-layer-status-${report.layer}`}>
          {STATUS_TEXT[report.status]}
          {report.status === 'not-measured' && report.reason !== undefined ? ` (${report.reason})` : ''}
        </span>
      </div>
      {report.items.length > 0 ? (
        <ul className="m-0 grid list-none gap-1 p-0 text-sm">
          {report.items.map((item, i) => (
            <ItemRow key={`${item.itemType}-${item.runtimeVersion ?? 'any'}-${i}`} item={item} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
function SideColumn({ title, m }: { readonly title: string; readonly m: SideMeasurement | null }) {
  return (
    <div className="grid gap-1" data-testid={`measured-${title.toLowerCase()}`}>
      <span className="eyebrow">{title} run</span>
      {m === null ? (
        <span className="telemetry">no stream</span>
      ) : (
        <>
          <span className="telemetry" data-testid={`measured-${title.toLowerCase()}-holes`}>
            buffered: {holesSummary(m)}
          </span>
          <span className="telemetry" data-testid={`measured-${title.toLowerCase()}-step`}>
            mediaTime: {stepSummary(m)}
          </span>
          <span className="telemetry">
            {m.bufferedSamples} buffered samples · {m.frames} frames · {m.hlsEvents} hls.js events · {m.waitingEvents} waiting
          </span>
        </>
      )}
    </div>
  );
}
function PatchDiffCard({ diff, note }: { readonly diff: PatchDiff | null; readonly note: string | null }) {
  return (
    <div className="rc-panel" data-testid="patch-diff">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="eyebrow m-0">Candidate_Patch (single variable)</h4>
        <EvidenceTag layer="structural" />
      </div>
      {diff === null ? (
        <p className="telemetry m-0" data-testid="patch-diff-none">
          No Candidate_Patch applies{note !== null ? `: ${note}` : '.'}
        </p>
      ) : (
        <>
          <p className="telemetry m-0">
            changed field <code data-testid="patch-diff-field">{diff.field}</code>
          </p>
          <p className="telemetry m-0 rc-diff-line" data-kind="before" data-testid="patch-diff-before">
            − {formatValue(diff.before)}
          </p>
          <p className="telemetry m-0 rc-diff-line" data-kind="after" data-testid="patch-diff-after">
            + {formatValue(diff.after)}
          </p>
        </>
      )}
    </div>
  );
}
function Measured({ result }: { readonly result: RecipientComparison }) {
  const { difference, measured } = result;
  return (
    <div className="rc-panel" data-testid="measured-difference" data-kind={difference.kind}>
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="eyebrow m-0">Measured difference between broken and patched runs</h4>
        <EvidenceTag layer="player" />
        <EvidenceTag layer="observable" />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <SideColumn title="Broken" m={measured.broken} />
        <SideColumn title="Patched" m={measured.patched} />
      </div>
      <p className="m-0" data-testid="measured-difference-holes">
        {difference.holes}
      </p>
      <p className="telemetry m-0" data-testid="measured-difference-step">
        {difference.step}
      </p>
    </div>
  );
}
function PatchedAgainstExpectation({ result }: { readonly result: ComparisonResult }) {
  return (
    <p className="telemetry m-0" data-testid="patched-vs-expectation">
      The same expectation applied to the patched run: {result.statement} The expectation describes the broken stream, so a divergence here
      shows what the patch changed, not a failure.
    </p>
  );
}
export function RevealPanel({ view }: RevealPanelProps) {
  const result = asRecipientComparison(view.comparison);
  const source = view.entry?.source ?? 'hash';
  return (
    <section aria-labelledby="reveal-title" className="grid gap-3" data-testid="reveal-panel" data-state={view.state}>
      <h3 id="reveal-title" className="eyebrow" style={{ color: 'var(--color-cyan-glow)' }}>
        Sender expectation revealed
      </h3>
      <p className="telemetry m-0" data-testid="reveal-origin">
        {ORIGIN_TEXT[source]}
      </p>
      {result === null ? (
        <p className="telemetry m-0" data-testid="reveal-comparing">
          Both replays finished. Comparing the expectation with what this replay measured…
        </p>
      ) : (
        <>
          <ReplayNotes replay={result.replay} />
          <Verdict result={result.broken} />
          <ReproducedLine result={result.broken} />
          <section className="grid gap-2" aria-label="Expectation next to measurement" data-testid="reveal-layers">
            <h4 className="eyebrow m-0">Expectation next to measurement (broken stream, {runtimeText(result.runtimeVersion)})</h4>
            {result.broken.layers.map((report) => (
              <LayerCard key={report.layer} report={report} />
            ))}
          </section>
          {result.expectation.notes.length > 0 ? (
            <ul className="telemetry m-0 list-none p-0" data-testid="reveal-notes">
              {result.expectation.notes.map((note) => (
                <li key={note}>Sender note: {note}</li>
              ))}
            </ul>
          ) : null}
          <div className="grid gap-3 md:grid-cols-2" data-testid="reveal-patch-row">
            <PatchDiffCard diff={view.streams?.patchDiff ?? null} note={view.streams?.patchNote ?? null} />
            <Measured result={result} />
          </div>
          {result.patchedAgainstSameExpectation !== null ? <PatchedAgainstExpectation result={result.patchedAgainstSameExpectation} /> : null}
        </>
      )}
    </section>
  );
}

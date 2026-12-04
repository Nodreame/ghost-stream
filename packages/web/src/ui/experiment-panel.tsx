/**
 * Fault_Experiment panel (task 16.5; Requirements 18.5, 18.7, 8.2, 8.4, 8.6).
 *
 * Select F1 to F5. For the selected experiment the panel shows:
 *
 *   - Structural findings        `structural`  Core analyses of the grafted output
 *   - Candidate patch            `structural`  the single changed field, before and after
 *   - Public timing disclosure   the recipe's timing values, viewable with no confirmation
 *   - Evidence ledger            which layers have recorded data and which have none
 *   - Runtime status             one row per pinned runtime and case
 *
 * Honesty rules (Architecture Invariant 2):
 *   - The panel only reads. Telemetry comes from the shared collector, and the model comes from Core
 *     analyses of the public recipe grafted onto the public donor. The panel never calls the Grafter.
 *   - A runtime row says `structurally present, not observed` until the gating helper finds a `player`
 *     or `observable` record of that runtime. A case without an honest signature says so and is never
 *     labelled reproduced. A runtime without records reads `not measured`.
 *   - The F1 labels use the same function as the hero comparison, on the hero's right player.
 *
 * Nothing here reads the disclosure gate. The export gate (task 16.7) mounts in `DisclosureGateSlot`.
 */
import { useCallback, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { DisclosureGateSlot } from './disclosure-gate-slot';
import { EvidenceTag } from './evidence-legend';
import { useInitialState } from './use-initial-state';
import {
  EXPERIMENTS,
  experimentPlayerIds,
  getExperiment,
  getExperimentModel,
  getExperimentView,
  isExperimentModelError,
  buildLedger,
  buildRuntimeRows,
} from '../experiments';
import type { CaseModel, ExperimentModel, FaultId, LedgerRow, RuntimeRow } from '../experiments';
import { useTelemetryRecords } from '../telemetry/react';
import type { TelemetryRecord } from '../telemetry/types';

export interface ExperimentPanelProps {
  /** The experiment selected at first render. Default `F1`, the experiment of the hero comparison. */
  readonly initialFaultId?: FaultId;
}

export function ExperimentPanel({ initialFaultId = 'F1' }: ExperimentPanelProps) {
  const [selected, setSelected] = useState<FaultId>(initialFaultId);
  const initial = useInitialState();
  const experiment = getExperiment(selected);

  const model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel(selected, initial.state.donors) : null),
    [initial, selected],
  );

  // Only records of this experiment's players can label it, so read only those.
  const playerIds = useMemo(() => experimentPlayerIds(experiment), [experiment]);
  const ownRecords = useCallback((record: TelemetryRecord) => playerIds.includes(record.playerId), [playerIds]);
  const records = useTelemetryRecords(ownRecords);

  const structuralCount = model !== null && !isExperimentModelError(model) ? structuralFindingCount(model) : 0;
  const ledger = useMemo(() => buildLedger(records, playerIds, structuralCount), [records, playerIds, structuralCount]);
  const rows = useMemo(() => buildRuntimeRows(records, experiment), [records, experiment]);

  const View = getExperimentView(selected);
  const titleId = useId();

  return (
    <section
      aria-labelledby={titleId}
      data-testid="experiment-panel"
      data-fault={selected}
      className="exp-panel p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={titleId} className="eyebrow">
          Fault experiments
        </h2>
        <ExperimentSelector selected={selected} onSelect={setSelected} />
      </div>

      <p className="mt-3 text-sm leading-snug text-ink" data-testid="experiment-summary">
        <b>
          {experiment.id} · {experiment.title}.
        </b>{' '}
        <span className="text-ink-dim">{experiment.summary}</span>
      </p>

      {initial.status === 'loading' ? (
        <p className="telemetry mt-3" role="status" data-testid="experiment-loading">
          loading donors…
        </p>
      ) : null}
      {initial.status === 'error' ? (
        <p className="engine-message engine-message-error mt-3" role="alert" data-testid="experiment-unavailable">
          Experiments unavailable: the donors did not load ({initial.error.kind}).
        </p>
      ) : null}
      {model !== null && isExperimentModelError(model) ? (
        <p className="engine-message engine-message-error mt-3" role="alert" data-testid="experiment-error">
          Could not build {model.faultId} ({model.caseId}) at the {model.stage} step: {model.message}
        </p>
      ) : null}

      {model !== null && !isExperimentModelError(model) ? (
        <div className="mt-4 grid gap-4" data-testid="experiment-body">
          <div className="grid gap-4 lg:grid-cols-2">
            {model.cases.map((caseModel) => (
              <CaseCards key={caseModel.caseId} caseModel={caseModel} showTitle={model.cases.length > 1} />
            ))}
          </div>
          <DisclosureGateSlot faultId={selected} />
        </div>
      ) : null}

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <EvidenceLedger ledger={ledger} playerIds={playerIds} />
        <RuntimeStatus rows={rows} />
      </div>

      {View !== null ? (
        <div className="mt-4" data-testid="experiment-view-slot" data-fault={selected}>
          <View faultId={selected} />
        </div>
      ) : null}
    </section>
  );
}

const structuralFindingCount = (model: ExperimentModel): number =>
  model.cases.reduce((total, c) => total + c.findings.length, 0);

// ---------------------------------------------------------------------------------------------

function ExperimentSelector(props: { readonly selected: FaultId; readonly onSelect: (id: FaultId) => void }) {
  const refs = useRef(new Map<FaultId, HTMLButtonElement>());
  const labelId = useId();

  const select = (id: FaultId, focus: boolean): void => {
    props.onSelect(id);
    if (focus) refs.current.get(id)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const last = EXPERIMENTS.length - 1;
    let target: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = index === last ? 0 : index + 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = index === 0 ? last : index - 1;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = last;
    if (target === null) return;
    event.preventDefault();
    select(EXPERIMENTS[target]!.id, true);
  };

  return (
    <div className="flex flex-col gap-1" data-testid="experiment-selector">
      <span id={labelId} className="eyebrow">
        Experiment
      </span>
      <div role="radiogroup" aria-labelledby={labelId} className="segmented exp-selector">
        {EXPERIMENTS.map((experiment, index) => {
          const checked = experiment.id === props.selected;
          return (
            <button
              key={experiment.id}
              ref={(el) => {
                if (el === null) refs.current.delete(experiment.id);
                else refs.current.set(experiment.id, el);
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={`${experiment.id} ${experiment.title}`}
              title={experiment.title}
              tabIndex={checked ? 0 : -1}
              data-testid={`experiment-${experiment.id}`}
              className="segmented-option"
              onClick={() => select(experiment.id, false)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {experiment.id}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

function CaseCards({ caseModel, showTitle }: { readonly caseModel: CaseModel; readonly showTitle: boolean }) {
  const id = caseModel.caseId;
  return (
    <div className="grid content-start gap-4" data-testid={`case-${id}`}>
      {showTitle ? (
        <p className="m-0 text-sm text-ink">
          <b>{caseModel.title}.</b> <span className="text-ink-dim">{caseModel.summary}</span>
        </p>
      ) : null}

      <article className="exp-card" aria-label={`Structural findings, ${caseModel.title}`} data-testid={`findings-${id}`}>
        <header className="flex items-center justify-between gap-2">
          <h3 className="eyebrow m-0">Structural findings</h3>
          <EvidenceTag layer="structural" />
        </header>
        <dl className="m-0 mt-2 grid gap-2">
          {caseModel.findings.map((f) => (
            <div key={f.id + f.value} className="grid gap-0.5" data-testid={`finding-${id}-${f.id}`} data-layer={f.layer}>
              <dt className="text-xs text-ink-dim">{f.title}</dt>
              <dd className="telemetry m-0">
                <b>{f.value}</b>
                {f.detail !== null ? <span className="text-ink-faint"> · {f.detail}</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      </article>

      <article className="exp-card" aria-label={`Candidate patch, ${caseModel.title}`} data-testid={`patch-${id}`}>
        <header className="flex items-center justify-between gap-2">
          <h3 className="eyebrow m-0">Candidate patch</h3>
          <EvidenceTag layer="structural" />
        </header>
        {caseModel.patch !== null ? (
          <>
            <p className="m-0 mt-2 text-xs leading-snug text-ink-dim" data-testid={`patch-summary-${id}`}>
              {caseModel.patch.summary}
            </p>
            <div
              className="diff mt-2"
              role="group"
              aria-label={`Diff of ${caseModel.patch.field}`}
              data-testid={`patch-diff-${id}`}
              data-field={caseModel.patch.field}
            >
              {caseModel.patch.lines.map((line) => (
                <p
                  key={line.sign}
                  className="diff-line"
                  data-sign={line.sign}
                  data-testid={`patch-line-${id}-${line.sign === '+' ? 'after' : 'before'}`}
                >
                  <span className="diff-sign" aria-hidden="true">
                    {line.sign === '-' ? '−' : '+'}
                  </span>
                  <span className="sr-only">{line.sign === '-' ? 'before: ' : 'after: '}</span>
                  {line.text}
                </p>
              ))}
            </div>
            <p className="telemetry m-0 mt-2">
              One field changes. A structural edit, not a claim about playback.
            </p>
          </>
        ) : (
          <p className="m-0 mt-2 text-xs leading-snug text-ink-dim" data-testid={`patch-none-${id}`}>
            {caseModel.patchNote}
          </p>
        )}
      </article>

      <article className="exp-card" aria-label={`Public timing disclosure, ${caseModel.title}`} data-testid={`disclosure-${id}`}>
        <details open>
          <summary className="exp-summary">
            <h3 className="eyebrow m-0 inline">Public timing disclosure</h3>
            <span className="chip ml-2" data-testid={`disclosure-count-${id}`}>
              {caseModel.disclosure.length} values
            </span>
          </summary>
          <p className="m-0 mt-2 text-xs leading-snug text-ink-dim">
            Every timing value an export would carry. No confirmation is needed to view this list or to play the stream.
          </p>
          <ul className="exp-disclosure-list m-0 mt-2 grid list-none gap-0.5 p-0" data-testid={`disclosure-list-${id}`}>
            {caseModel.disclosure.map((item) => (
              <li key={item.field} className="telemetry flex flex-wrap justify-between gap-x-3" data-field={item.field}>
                <span>{item.field}</span>
                <b>{item.value}</b>
              </li>
            ))}
          </ul>
        </details>
      </article>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

function EvidenceLedger(props: { readonly ledger: readonly LedgerRow[]; readonly playerIds: readonly string[] }) {
  const recorded = props.ledger.filter((r) => r.state === 'recorded').map((r) => r.layer);
  const empty = props.ledger.filter((r) => r.state !== 'recorded').map((r) => r.layer);
  return (
    <article className="exp-card" aria-label="Evidence ledger" data-testid="evidence-ledger">
      <header className="flex items-center justify-between gap-2">
        <h3 className="eyebrow m-0">Evidence ledger</h3>
        <span className="telemetry" data-testid="ledger-players">
          players: {props.playerIds.join(', ')}
        </span>
      </header>
      <p className="telemetry m-0 mt-2" data-testid="ledger-summary">
        recorded: <b>{recorded.length === 0 ? 'none' : recorded.join(', ')}</b> · no data:{' '}
        <b>{empty.length === 0 ? 'none' : empty.join(', ')}</b>
      </p>
      <ul className="m-0 mt-2 grid list-none gap-2 p-0">
        {props.ledger.map((row) => (
          <li
            key={row.layer}
            className="ledger-row"
            data-testid={`ledger-${row.layer}`}
            data-state={row.state}
            data-count={row.count}
          >
            <EvidenceTag layer={row.layer} />
            <b className="telemetry">{row.text}</b>
            <span className="text-xs text-ink-faint">{row.source}</span>
          </li>
        ))}
      </ul>
    </article>
  );
}

function RuntimeStatus({ rows }: { readonly rows: readonly RuntimeRow[] }) {
  const multiCase = new Set(rows.map((r) => r.caseId)).size > 1;
  return (
    <article className="exp-card" aria-label="Runtime status" data-testid="runtime-status">
      <header className="flex items-center justify-between gap-2">
        <h3 className="eyebrow m-0">Per-runtime status</h3>
        <span className="telemetry">player and observable evidence only</span>
      </header>
      <ul className="m-0 mt-2 grid list-none gap-3 p-0">
        {rows.map((row) => (
          <li
            key={`${row.caseId}-${row.runtimeVersion}`}
            className="grid gap-1"
            data-testid={`runtime-row-${row.caseId}-${row.runtimeVersion}`}
            data-runtime={row.runtimeVersion}
            data-reproduced={row.reproduced}
            data-measured={row.measurement.measured}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="chip">hls.js {row.runtimeVersion}</span>
              {multiCase ? <span className="text-xs text-ink-dim">{row.caseTitle}</span> : null}
              <span
                className="exp-status"
                data-reproduced={row.reproduced}
                data-has-signature={row.hasSignature}
                data-testid={`runtime-label-${row.caseId}-${row.runtimeVersion}`}
              >
                {row.label}
              </span>
              {row.layers.map((layer) => (
                <EvidenceTag key={layer} layer={layer} />
              ))}
            </div>
            <p className="telemetry m-0" data-testid={`runtime-measured-${row.caseId}-${row.runtimeVersion}`}>
              {row.measurement.text}
            </p>
            {row.note !== null ? <p className="m-0 text-xs leading-snug text-ink-faint">{row.note}</p> : null}
            {row.hypothesis !== null ? (
              <p
                className="m-0 text-xs leading-snug text-ink-dim"
                data-testid={`hypothesis-${row.caseId}-${row.runtimeVersion}`}
              >
                {row.hypothesis}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </article>
  );
}

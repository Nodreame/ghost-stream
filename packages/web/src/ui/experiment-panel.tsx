/**
 * Experiment studio (tasks 16.5, 22.4; Requirements 18.5, 18.7, 8.2, 8.4, 8.6, 31.7, 31.8).
 *
 * The export gate slot sits prominently above a three-tab studio:
 *
 *   Fault Scenarios (F1 to F5)   selector, runtime switcher, structural findings, candidate patch and
 *                                the live F2, F4 and F5 views
 *   Frankenstein Chimera & Kiro MCP Lab   the organ diagram and the in-memory MCP tool preview
 *   Provenance & Evidence Ledger donor manifest check, public timing disclosure, evidence ledger and
 *                                per-runtime status
 *
 * Inactive panels stay MOUNTED with the `hidden` attribute, so selection, run state and telemetry
 * subscriptions survive a tab switch and every DOM query stays deterministic.
 *
 * Honesty rules (Architecture Invariant 2):
 *   - The panel only reads. Telemetry comes from the shared collector, and the model comes from Core
 *     analyses of the public recipe grafted onto the public donor. The panel never calls the Grafter.
 *   - A runtime row says `structurally present, not observed` until the gating helper finds a `player`
 *     or `observable` record of that runtime. A case without an honest signature says so and is never
 *     labelled reproduced. A runtime without records reads `not measured`.
 *   - The F1 labels use the same function as the hero comparison, on the hero's right player.
 *
 * Nothing here reads the disclosure gate state. The export gate mounts in `DisclosureGateSlot`.
 */
import { useCallback, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { ChimeraKiroLab } from './chimera-kiro-lab';
import { DisclosureGateSlot } from './disclosure-gate-slot';
import { DonorManifestCard } from './donor-provenance';
import { RuntimeSwitcher } from './runtime-switcher';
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
import './studio.css';

export const STUDIO_TABS = [
  { id: 'scenarios', label: 'Fault Scenarios (F1 to F5)' },
  { id: 'chimera-kiro', label: 'Frankenstein Chimera & Kiro MCP Lab' },
  { id: 'provenance', label: 'Provenance & Evidence Ledger' },
] as const;
export type StudioTabId = (typeof STUDIO_TABS)[number]['id'];

export const F5_RUNTIME_CALLOUT = 'Switch runtime to compare 1.6.13 and 1.7.4 on the +2.00 s boundary.';

export interface ExperimentPanelProps {
  /** The experiment selected at first render. Default `F1`, the experiment of the hero comparison. */
  readonly initialFaultId?: FaultId;
  /** The tab shown at first render. Default `scenarios`. */
  readonly initialTab?: StudioTabId;
}

export function ExperimentPanel({ initialFaultId = 'F1', initialTab = 'scenarios' }: ExperimentPanelProps) {
  const [selected, setSelected] = useState<FaultId>(initialFaultId);
  const [tab, setTab] = useState<StudioTabId>(initialTab);
  const initial = useInitialState();
  const experiment = getExperiment(selected);

  const model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel(selected, initial.state.donors) : null),
    [initial, selected],
  );
  const donor = initial.status === 'ready' ? (initial.state.donors.byId[experiment.donorId] ?? null) : null;
  const manifestEntry = initial.status === 'ready' ? (initial.state.donors.manifest.donors[experiment.donorId] ?? null) : null;

  // Only records of this experiment's players can label it, so read only those.
  const playerIds = useMemo(() => experimentPlayerIds(experiment), [experiment]);
  const ownRecords = useCallback((record: TelemetryRecord) => playerIds.includes(record.playerId), [playerIds]);
  const records = useTelemetryRecords(ownRecords);

  const structuralCount = model !== null && !isExperimentModelError(model) ? structuralFindingCount(model) : 0;
  const ledger = useMemo(() => buildLedger(records, playerIds, structuralCount), [records, playerIds, structuralCount]);
  const rows = useMemo(() => buildRuntimeRows(records, experiment), [records, experiment]);

  const View = getExperimentView(selected);
  const titleId = useId();
  const readyModel = model !== null && !isExperimentModelError(model) ? model : null;

  return (
    <section
      aria-labelledby={titleId}
      data-testid="experiment-panel"
      data-fault={selected}
      className="exp-panel p-5"
    >
      <h2 id={titleId} className="section-title">
        Share and study
      </h2>

      <div className="mt-3" data-testid="studio-gate">
        <DisclosureGateSlot faultId={selected} />
      </div>

      <StudioTabs active={tab} onSelect={setTab} />

      <StudioPanel id="scenarios" active={tab}>
        <div className="exp-toolbar" role="toolbar" aria-label="Experiment and runtime" data-testid="experiment-toolbar">
          <ExperimentSelector selected={selected} onSelect={setSelected} />
          <RuntimeSwitcher highlight={selected === 'F5'} />
        </div>

        {selected === 'F5' ? (
          <p className="exp-callout mt-3" role="note" data-testid="f5-runtime-callout">
            {F5_RUNTIME_CALLOUT} The F5 live view below runs both pinned runtimes side by side.
          </p>
        ) : null}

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

        {readyModel !== null ? (
          <div className="mt-4 grid gap-4" data-testid="experiment-body">
            {readyModel.cases.map((caseModel) => (
              <CaseCards key={caseModel.caseId} caseModel={caseModel} showTitle={readyModel.cases.length > 1} />
            ))}
          </div>
        ) : null}

        {View !== null ? (
          <div className="mt-4" data-testid="experiment-view-slot" data-fault={selected}>
            <View faultId={selected} />
          </div>
        ) : null}
      </StudioPanel>

      <StudioPanel id="chimera-kiro" active={tab}>
        <ChimeraKiroLab faultId={selected} />
      </StudioPanel>

      <StudioPanel id="provenance" active={tab}>
        <div className="grid gap-4">
          <DonorManifestCard donor={donor} entry={manifestEntry} />
          {readyModel !== null ? (
            <div className={`grid gap-4 ${readyModel.cases.length > 1 ? 'lg:grid-cols-2' : ''}`} data-testid="provenance-disclosure">
              {readyModel.cases.map((caseModel) => (
                <CaseDisclosure key={caseModel.caseId} caseModel={caseModel} showTitle={readyModel.cases.length > 1} />
              ))}
            </div>
          ) : null}
          <div className="grid gap-4 lg:grid-cols-2">
            <EvidenceLedger ledger={ledger} playerIds={playerIds} />
            <RuntimeStatus rows={rows} />
          </div>
        </div>
      </StudioPanel>
    </section>
  );
}

const structuralFindingCount = (model: ExperimentModel): number =>
  model.cases.reduce((total, c) => total + c.findings.length, 0);

// ---------------------------------------------------------------------------------------------
// Studio tabs: ARIA tablist with a roving tabindex. Arrow keys, Home and End move and select.

const tabId = (id: StudioTabId): string => `tab-${id}`;
const panelId = (id: StudioTabId): string => `panel-${id}`;

function StudioTabs(props: { readonly active: StudioTabId; readonly onSelect: (id: StudioTabId) => void }) {
  const refs = useRef(new Map<StudioTabId, HTMLButtonElement>());

  const select = (id: StudioTabId, focus: boolean): void => {
    props.onSelect(id);
    if (focus) refs.current.get(id)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const last = STUDIO_TABS.length - 1;
    let target: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = index === last ? 0 : index + 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = index === 0 ? last : index - 1;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = last;
    if (target === null) return;
    event.preventDefault();
    select(STUDIO_TABS[target]!.id, true);
  };

  return (
    <div role="tablist" aria-label="Studio" className="studio-tabs mt-4" data-testid="studio-tabs">
      {STUDIO_TABS.map((tab, index) => {
        const selected = tab.id === props.active;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              if (el === null) refs.current.delete(tab.id);
              else refs.current.set(tab.id, el);
            }}
            type="button"
            role="tab"
            id={tabId(tab.id)}
            aria-selected={selected}
            aria-controls={panelId(tab.id)}
            tabIndex={selected ? 0 : -1}
            data-testid={tabId(tab.id)}
            className="studio-tab"
            onClick={() => select(tab.id, false)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

function StudioPanel(props: { readonly id: StudioTabId; readonly active: StudioTabId; readonly children: ReactNode }) {
  return (
    <div
      role="tabpanel"
      id={panelId(props.id)}
      aria-labelledby={tabId(props.id)}
      hidden={props.id !== props.active}
      data-testid={panelId(props.id)}
      className="studio-panel pt-4"
    >
      {props.children}
    </div>
  );
}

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
      <span id={labelId} className="field-label">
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

      <div className="grid content-start gap-4 md:grid-cols-2">
        <article className="exp-card" aria-label={`Structural findings, ${caseModel.title}`} data-testid={`findings-${id}`}>
          <header className="flex items-center justify-between gap-2">
            <h3 className="card-title">Structural findings</h3>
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
            <h3 className="card-title">Candidate patch</h3>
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
      </div>
    </div>
  );
}


function CaseDisclosure({ caseModel, showTitle }: { readonly caseModel: CaseModel; readonly showTitle: boolean }) {
  const id = caseModel.caseId;
  return (
    <div className="grid content-start gap-2" data-testid={`case-disclosure-${id}`}>
      {showTitle ? (
        <p className="m-0 text-sm text-ink">
          <b>{caseModel.title}.</b>
        </p>
      ) : null}
      <article className="exp-card" aria-label={`Public timing disclosure, ${caseModel.title}`} data-testid={`disclosure-${id}`}>
        <details open>
          <summary className="exp-summary">
            <h3 className="card-title inline">Public timing disclosure</h3>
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
        <h3 className="card-title">Evidence ledger</h3>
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
        <h3 className="card-title">Per-runtime status</h3>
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

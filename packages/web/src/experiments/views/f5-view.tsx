/**
 * F5 live view (task 16.6; Requirements 12.3 - 12.6, 11.7, 20.3).
 *
 * Both pinned runtimes (hls.js 1.7.4 and 1.6.13) play the SAME grafted output at the same time, each in
 * its own independent session (`f5-<case>-<version>`): own `Hls`, own `<video>`, own Virtual_Loader and
 * own virtual file map. Nothing links the playheads, and this view never seeks.
 *
 * Cases per runtime:
 *   absorbed +30.0 s   segment starts 0, 32, 34, 36 s
 *   boundary +2.00 s   segment starts 0, 4, 6, 8 s (the jump equals the segment duration)
 *   F1 control         segment starts 0, 3.25, 5.25, 7.25 s: the +1.25 s jump of F1, the pairing partner
 *
 * What is claimed, and from what:
 *  - `absorbed`      player layer: the run ended, `buffered` has data, and NO buffered hole was recorded.
 *  - `hole observed` player layer: at least one buffered hole was recorded.
 *  - `not measured`  anything else (no run, no data, or a run that did not end without a hole).
 *  - The `>` versus `>=` threshold claim is a HYPOTHESIS. It becomes "supported by recorded evidence"
 *    only when BOTH runtimes are measured at the +2.00 s case and their outcomes differ, and "not
 *    supported by this run" when they are equal. The code never assumes they differ.
 */
import { useCallback, useMemo } from 'react';
import { f1Signature } from '../../telemetry/signatures';
import { signatureStatusFor } from '../../engine/evidence';
import { useInitialState } from '../../ui/use-initial-state';
import { EvidenceTag } from '../../ui/evidence-legend';
import { useTelemetryRecords } from '../../telemetry/react';
import type { RuntimeVersion, TelemetryRecord } from '../../telemetry/types';
import { RUNTIME_ORDER, getExperiment } from '../catalog';
import { getExperimentModel, isExperimentModelError } from '../model';
import type { CaseModel } from '../model';
import type { ExperimentViewProps } from '../views';
import { F5_CONTROL_PLAYER_IDS, runtimePlayerId } from './ids';
import {
  HYPOTHESIS_CLAIM,
  OUTCOME_TEXT,
  evaluateThresholdHypothesis,
  fmtErrors,
  fmtEvents,
  fmtOffsets,
  fmtRanges,
  jumpOutcome,
  readPlayer,
} from './measure';
import type { JumpOutcome, PlayerReadout } from './measure';
import { Readout, RunBar, TRIAL_PHASE_TEXT, TrialVideo, ViewMessage } from './shared';
import { streamOf } from './streams';
import { useExperimentSessions } from './use-experiment-sessions';
import { useRunControl } from './use-run-control';
import type { TrialPhase } from './runner';

type F5CaseKey = 'absorbed' | 'boundary' | 'control';

const CASE_KEYS: readonly F5CaseKey[] = ['control', 'absorbed', 'boundary'];
const CASE_TITLE: Readonly<Record<F5CaseKey, string>> = {
  control: 'F1 control (+1.25 s jump)',
  absorbed: 'F5 absorbed (+30.0 s jump)',
  boundary: 'F5 boundary (+2.00 s jump)',
};
const NOT_MEASURED = 'not measured';

/** Telemetry key of one case on one runtime. */
export function f5PlayerId(key: F5CaseKey, version: RuntimeVersion): string {
  if (key === 'control') return F5_CONTROL_PLAYER_IDS[version];
  return runtimePlayerId('F5', key === 'absorbed' ? 'absorbed-30s' : 'boundary-2s', version);
}

const ALL_IDS: readonly string[] = RUNTIME_ORDER.flatMap((v) => CASE_KEYS.map((k) => f5PlayerId(k, v)));

export function F5View(_props: ExperimentViewProps) {
  const initial = useInitialState();
  const sessions = useExperimentSessions();
  const { runner, trialView, hostRef, hostFor } = sessions;
  // F5 runs both pinned runtimes at once, so the runtime switcher does not apply to it.
  const run = useRunControl(sessions, null);

  const f5Model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel('F5', initial.state.donors) : null),
    [initial],
  );
  const f1Model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel('F1', initial.state.donors) : null),
    [initial],
  );
  const cases = useMemo((): Readonly<Record<F5CaseKey, CaseModel>> | null => {
    if (f5Model === null || f1Model === null || isExperimentModelError(f5Model) || isExperimentModelError(f1Model)) return null;
    const absorbed = f5Model.cases.find((c) => c.caseId === 'absorbed-30s');
    const boundary = f5Model.cases.find((c) => c.caseId === 'boundary-2s');
    const control = f1Model.cases[0];
    return absorbed !== undefined && boundary !== undefined && control !== undefined ? { absorbed, boundary, control } : null;
  }, [f5Model, f1Model]);

  const ownRecords = useCallback((r: TelemetryRecord) => ALL_IDS.includes(r.playerId), []);
  const records = useTelemetryRecords(ownRecords);

  const onRun = useCallback(async () => {
    if (cases === null) return;
    const token = run.begin();
    const opens = RUNTIME_ORDER.flatMap((version) =>
      CASE_KEYS.map((key) => {
        const playerId = f5PlayerId(key, version);
        const stream = streamOf(cases[key].output, playerId);
        return runner.open({
          playerId,
          runtime: version,
          vfs: stream.vfs,
          playlistUrl: stream.playlistUrl,
          host: hostFor(playerId),
          label: `${CASE_TITLE[key]} on hls.js ${version}`,
        });
      }),
    );
    run.settle(token, await Promise.all(opens));
  }, [cases, run, runner, hostFor]);

  const readouts = useMemo(() => {
    const out = new Map<string, PlayerReadout>();
    for (const id of ALL_IDS) out.set(id, readPlayer(records, id));
    return out;
  }, [records]);

  const outcomeOf = (key: F5CaseKey, version: RuntimeVersion): JumpOutcome => {
    const id = f5PlayerId(key, version);
    const phase: TrialPhase | null = trialView(id)?.phase ?? null;
    return jumpOutcome(readouts.get(id)!, phase);
  };

  const boundaryOutcomes: Record<RuntimeVersion, JumpOutcome> = {
    '1.6.13': outcomeOf('boundary', '1.6.13'),
    '1.7.4': outcomeOf('boundary', '1.7.4'),
  };
  const verdict = evaluateThresholdHypothesis(boundaryOutcomes);

  const unavailable =
    initial.status === 'error'
      ? 'The donors did not load, so there is nothing to play.'
      : (f5Model !== null && isExperimentModelError(f5Model)) || (f1Model !== null && isExperimentModelError(f1Model))
        ? 'Could not build the F5 streams.'
        : null;

  return (
    <section className="exp-live grid gap-4" aria-label="F5 live players" data-testid="f5-view" data-phase={run.phase}>
      <header className="grid gap-2">
        <h3 className="eyebrow m-0">Live players: both pinned runtimes on the same output</h3>
        <p className="m-0 text-xs leading-snug text-ink-dim">
          Six independent players: hls.js 1.7.4 and 1.6.13, each on the +30.0 s case, the +2.00 s case and the F1 control.
          Nothing links the playheads.
        </p>
      </header>

      <RunBar prefix="f5" run={run} ready={cases !== null} onRun={() => void onRun()} runtimeNote="both pinned runtimes" />

      {unavailable !== null ? <ViewMessage testId="f5-unavailable" error>{unavailable}</ViewMessage> : null}
      {run.error !== null ? (
        <ViewMessage testId="f5-error" error>
          {run.error}
        </ViewMessage>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {RUNTIME_ORDER.map((version) => (
          <section key={version} className="grid content-start gap-3" aria-label={`hls.js ${version}`} data-testid={`f5-runtime-${version}`}>
            <h4 className="eyebrow m-0">
              <span className="chip">hls.js {version}</span>
            </h4>
            {CASE_KEYS.map((key) => {
              const id = f5PlayerId(key, version);
              return (
                <RuntimeCaseCard
                  key={id}
                  caseKey={key}
                  version={version}
                  playerId={id}
                  readout={readouts.get(id)!}
                  records={records}
                  phase={trialView(id)?.phase ?? null}
                  started={trialView(id) !== null}
                  outcome={outcomeOf(key, version)}
                  hostRef={hostRef(id)}
                  message={trialView(id)?.message ?? null}
                />
              );
            })}
          </section>
        ))}
      </div>

      <div className="exp-card grid gap-2" data-testid="f5-pairing">
        <h4 className="eyebrow m-0">Negative control pairing: F1 and F5</h4>
        <p className="m-0 text-xs leading-snug text-ink-dim">
          F5 is paired with F1. Both grafts jump forward with no #EXT-X-DISCONTINUITY. The outcomes below are what each
          runtime recorded, not what is expected.
        </p>
        <table className="exp-table telemetry" data-testid="f5-pairing-table">
          <thead>
            <tr>
              <th scope="col">runtime</th>
              {CASE_KEYS.map((key) => (
                <th key={key} scope="col">
                  {CASE_TITLE[key]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {RUNTIME_ORDER.map((version) => (
              <tr key={version}>
                <th scope="row">hls.js {version}</th>
                {CASE_KEYS.map((key) => {
                  const outcome = outcomeOf(key, version);
                  return (
                    <td key={key} data-testid={`f5-pair-${key}-${version}`} data-outcome={outcome}>
                      {OUTCOME_TEXT[outcome]}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="telemetry m-0">
          <EvidenceTag layer="player" /> buffered holes of each run. The outcome is read after the run ended.
        </p>
      </div>

      <div
        className="exp-card grid gap-2"
        aria-label="Threshold claim"
        data-testid="f5-hypothesis"
        data-verdict={verdict.kind}
      >
        <h4 className="eyebrow m-0">Threshold claim at +2.00 s: &gt; versus &gt;=</h4>
        <p className="m-0 text-xs leading-snug text-ink-dim" data-testid="f5-hypothesis-claim">
          {HYPOTHESIS_CLAIM}
        </p>
        <p className="exp-claim" data-testid="f5-hypothesis-label" data-verdict={verdict.kind}>
          {verdict.label}
        </p>
        <p className="telemetry m-0" data-testid="f5-hypothesis-detail">
          <EvidenceTag layer="player" /> recorded at +2.00 s: {verdict.detail}
        </p>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------

function RuntimeCaseCard(props: {
  readonly caseKey: F5CaseKey;
  readonly version: RuntimeVersion;
  readonly playerId: string;
  readonly readout: PlayerReadout;
  readonly records: readonly TelemetryRecord[];
  readonly phase: TrialPhase | null;
  readonly started: boolean;
  readonly outcome: JumpOutcome;
  readonly hostRef: (element: HTMLElement | null) => void;
  readonly message: string | null;
}) {
  const { caseKey, version, readout, playerId } = props;
  const id = `${caseKey}-${version}`;
  const signature = useMemo(() => {
    if (caseKey === 'control') return f1Signature();
    const caseId = caseKey === 'absorbed' ? 'absorbed-30s' : 'boundary-2s';
    return getExperiment('F5').cases.find((c) => c.id === caseId)?.signature ?? null;
  }, [caseKey]);
  const status = useMemo(
    () =>
      signature === null
        ? null
        : signatureStatusFor(props.records, signature, {
            playerIds: [playerId],
            runtimeVersion: version,
            structurallyPresent: true,
          }),
    [props.records, signature, playerId, version],
  );
  const started = props.started;
  const tone = caseKey === 'control' ? 'crimson' : 'cyan';

  return (
    <article className="exp-card grid content-start gap-2" aria-label={`${CASE_TITLE[caseKey]} on hls.js ${version}`} data-testid={`f5-card-${id}`} data-outcome={props.outcome}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="eyebrow m-0">{CASE_TITLE[caseKey]}</h5>
        <span className="telemetry" data-testid={`f5-phase-${id}`}>
          {TRIAL_PHASE_TEXT[props.phase ?? 'not-started']}
        </span>
      </header>
      <TrialVideo hostRef={props.hostRef} testId={`f5-video-${id}`} tone={tone} caption={`${caseKey} · hls.js ${version}`} />
      <p className="exp-claim" data-testid={`f5-outcome-${id}`} data-outcome={props.outcome}>
        {OUTCOME_TEXT[props.outcome]}
      </p>
      {props.message !== null ? <p className="engine-message m-0">{props.message}</p> : null}
      <p className="telemetry m-0" data-testid={`f5-label-${id}`} data-reproduced={status?.reproduced ?? false}>
        {!started ? NOT_MEASURED : (status?.label ?? 'no signature defined')}
      </p>
      <Readout layer="player" label="buffered" testId={`f5-buffered-${id}`}>
        {!started ? NOT_MEASURED : fmtRanges(readout.buffered.latest)}
      </Readout>
      <Readout layer="player" label="buffered holes" testId={`f5-holes-${id}`} state={readout.buffered.holes.length > 0 ? 'hole' : 'none'}>
        {!started ? NOT_MEASURED : readout.buffered.holes.length === 0 ? 'none recorded' : fmtRanges(readout.buffered.holes)}
      </Readout>
      <Readout layer="player" label="timestampOffset" testId={`f5-offset-${id}`}>
        {!started ? NOT_MEASURED : fmtOffsets(readout)}
      </Readout>
      <Readout layer="player" label="hls.js events" testId={`f5-events-${id}`}>
        {!started ? NOT_MEASURED : fmtEvents(readout)}
      </Readout>
      <Readout layer="player" label="hls.js errors" testId={`f5-errors-${id}`}>
        {!started ? NOT_MEASURED : fmtErrors(readout)}
      </Readout>
      <Readout layer="observable" label="presented mediaTime" testId={`f5-mediatime-${id}`}>
        {readout.mediaTime.latest === null
          ? readout.mediaTime.unavailable
            ? 'unavailable (no requestVideoFrameCallback)'
            : NOT_MEASURED
          : `${readout.mediaTime.latest.toFixed(3)} s (range ${readout.mediaTime.min!.toFixed(2)} to ${readout.mediaTime.max!.toFixed(2)} s, ${readout.mediaTime.frames} frames)`}
      </Readout>
    </article>
  );
}

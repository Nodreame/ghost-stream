/**
 * F4 live view (task 16.6; Requirements 11.3 - 11.7, 20.3, 20.4).
 *
 * Two trials on the same F4 output, each in its own fresh session with its own virtual file map:
 *
 *   cold trial  seeks once, right after MANIFEST_PARSED and before any fragment is parsed.
 *   warm trial  plays until every segment has been parsed (FRAG_PARSED for all of them), then seeks once.
 *
 * Both seek to the SAME recipe-derived target (`deriveF4Target`, a constant computed before either
 * trial starts). The seek is the only playhead write, goes through `requestSeek` (the sanctioned
 * stimulus API, which records a `stimulus` first), and acts on that trial's own session. One trial's
 * state never drives the other's seek: each handler below closes over its own trial and the constant.
 *
 * Readouts after the seek (side by side):
 *   selected segment       `frag.sn` of the first `hlsFragChanged` after the stimulus     `player`
 *   first presented frame  `mediaTime` of the first frame after the seek completed        `observable`
 *
 * A pair is `divergent` only when both values exist and differ, `same` when they are equal, and
 * `not measured` while either is missing. The structural prediction (which segment the playlist
 * bounds versus the media bounds select) is shown apart and labelled as a prediction.
 */
import { useCallback, useMemo, useState } from 'react';
import { useInitialState } from '../../ui/use-initial-state';
import { useWorkbench } from '../../ui/store';
import { requestSeek } from '../../player/seek';
import { useTelemetryRecords } from '../../telemetry/react';
import type { TelemetryRecord } from '../../telemetry/types';
import { EvidenceTag } from '../../ui/evidence-legend';
import { getExperimentModel, isExperimentModelError } from '../model';
import type { CaseModel } from '../model';
import type { ExperimentViewProps } from '../views';
import { deriveF4Target } from './f4-target';
import type { F4Target } from './f4-target';
import { casePlayerIds } from './ids';
import { compareReadings, fmtSeconds, measureSeek, sameMediaTime, sameNumber } from './measure';
import type { Comparison, SeekMeasurement } from './measure';
import { Readout, RunBar, TrialVideo, ViewMessage, trialPhaseText } from './shared';
import { streamOf } from './streams';
import { useExperimentSessions } from './use-experiment-sessions';
import { useRunControl } from './use-run-control';
import type { Trial, TrialView } from './runner';

/** Requester names stored on the stimulus records. */
export const COLD_REQUESTER = 'F4-cold-trial';
export const WARM_REQUESTER = 'F4-warm-trial';

const NOT_MEASURED = 'not measured';

export const COMPARISON_TEXT: Readonly<Record<Comparison, string>> = {
  'not-measured': 'not measured',
  same: 'same',
  divergent: 'divergent',
};

const frameText = (value: number | null): string => (value === null ? NOT_MEASURED : fmtSeconds(value));

const fragPlace = (sn: number | null, mediaSequence: number): string =>
  sn === null ? NOT_MEASURED : `sn ${sn} (segment ${sn - mediaSequence + 1})`;

export function F4View(_props: ExperimentViewProps) {
  const initial = useInitialState();
  const runtime = useWorkbench((s) => s.runtime);
  const sessions = useExperimentSessions();
  const { runner, trialView, hostRef, hostFor } = sessions;
  const run = useRunControl(sessions, runtime);
  const [coldId, warmId] = casePlayerIds('F4', 'default') as readonly [string, string];

  const model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel('F4', initial.state.donors) : null),
    [initial],
  );
  const f4Case: CaseModel | null = useMemo(() => {
    if (model === null || isExperimentModelError(model)) return null;
    return model.cases.find((c) => c.caseId === 'default') ?? null;
  }, [model]);
  const target: F4Target | null = useMemo(() => (f4Case === null ? null : deriveF4Target(f4Case.output)), [f4Case]);

  const [seekError, setSeekError] = useState<string | null>(null);

  const ownRecords = useCallback((r: TelemetryRecord) => r.playerId === coldId || r.playerId === warmId, [coldId, warmId]);
  const records = useTelemetryRecords(ownRecords);
  const cold = useMemo(() => measureSeek(records, coldId), [records, coldId]);
  const warm = useMemo(() => measureSeek(records, warmId), [records, warmId]);
  const coldView = trialView(coldId);
  const warmView = trialView(warmId);

  const onRun = useCallback(async () => {
    if (f4Case === null || target === null) return;
    setSeekError(null);
    const token = run.begin();
    const segmentCount = f4Case.output.playlist.segments.length;
    // The target is fixed here, before either trial exists. Both closures below capture this one value.
    const seekTo = target.targetS;
    const seekOnce = (trial: Trial, requester: string): void => {
      const result = requestSeek(trial.session, seekTo, requester);
      if (!result.ok && token.current()) setSeekError(`The seek of ${requester} was refused (${result.error.kind}).`);
    };

    const coldStream = streamOf(f4Case.output, 'f4-cold');
    const warmStream = streamOf(f4Case.output, 'f4-warm');
    const results = await Promise.all([
      runner.open({
        playerId: coldId,
        runtime,
        vfs: coldStream.vfs,
        playlistUrl: coldStream.playlistUrl,
        host: hostFor(coldId),
        label: 'F4 cold-seek player',
        prepare: (trial) => {
          let requested = false;
          // After MANIFEST_PARSED and before any fragment is parsed: the manifest has just been parsed.
          trial.onHls('MANIFEST_PARSED', () => {
            if (requested) return;
            requested = true;
            seekOnce(trial, COLD_REQUESTER);
          });
        },
      }),
      runner.open({
        playerId: warmId,
        runtime,
        vfs: warmStream.vfs,
        playlistUrl: warmStream.playlistUrl,
        host: hostFor(warmId),
        label: 'F4 warm-seek player',
        prepare: (trial) => {
          let requested = false;
          const parsed = new Set<number>();
          // Seek only once EVERY segment of this trial has been parsed by this trial's own player.
          trial.onHls('FRAG_PARSED', (data) => {
            const sn = (data as { frag?: { sn?: unknown } } | null)?.frag?.sn;
            if (typeof sn === 'number') parsed.add(sn);
            if (requested || parsed.size < segmentCount) return;
            requested = true;
            seekOnce(trial, WARM_REQUESTER);
          });
        },
      }),
    ]);
    run.settle(token, results);
  }, [f4Case, target, run, runner, coldId, warmId, runtime, hostFor]);

  const mediaSequence = f4Case?.output.playlist.mediaSequence ?? 0;
  const segmentComparison = compareReadings(cold.selectedSn, warm.selectedSn, sameNumber);
  const frameComparison = compareReadings(cold.firstFrameMediaTime, warm.firstFrameMediaTime, sameMediaTime);

  const unavailable =
    initial.status === 'error'
      ? 'The donors did not load, so there is nothing to play.'
      : model !== null && isExperimentModelError(model)
        ? `Could not build F4 (${model.caseId}) at the ${model.stage} step.`
        : f4Case !== null && target === null
          ? 'The F4 output has no EXTINF versus media divergence, so there is no seek target.'
          : null;

  return (
    <section className="exp-live grid gap-4" aria-label="F4 live trials" data-testid="f4-view" data-phase={run.phase}>
      <header className="grid gap-2">
        <h3 className="eyebrow m-0">Live trials: cold seek and warm seek</h3>
        <p className="m-0 text-xs leading-snug text-ink-dim">
          Two fresh players, one stimulus each. The seek is a recorded harness action, never evidence. Selected segment
          and first presented frame are measured after it.
        </p>
      </header>

      <RunBar prefix="f4" run={run} ready={f4Case !== null && target !== null} onRun={() => void onRun()} runtimeNote={`hls.js ${runtime}`} />

      {unavailable !== null ? <ViewMessage testId="f4-unavailable" error>{unavailable}</ViewMessage> : null}
      {run.error !== null ? (
        <ViewMessage testId="f4-error" error>
          {run.error}
        </ViewMessage>
      ) : null}
      {seekError !== null ? (
        <ViewMessage testId="f4-seek-error" error>
          {seekError}
        </ViewMessage>
      ) : null}

      {target !== null ? (
        <div className="exp-card grid gap-2" data-testid="f4-target">
          <div className="flex flex-wrap items-center gap-2">
            <EvidenceTag layer="structural" />
            <b className="telemetry" data-testid="f4-target-value">
              seek target {target.targetS.toFixed(3)} s
            </b>
          </div>
          <p className="m-0 text-xs leading-snug text-ink-dim" data-testid="f4-target-derivation">
            Derived from the recipe: segment {target.boundaryIndex + 1} ends at {target.playlistBoundS.toFixed(2)} s by cumulative
            EXTINF and at {target.mediaBoundS.toFixed(2)} s by cumulative media duration. The target is the midpoint. Both trials
            seek to this one value.
          </p>
          <p className="telemetry m-0" data-testid="f4-prediction">
            prediction, not a result: playlist bounds select{' '}
            {target.predictedPlaylistSegment === null ? 'no segment' : `segment ${target.predictedPlaylistSegment + 1}`}, media
            bounds select{' '}
            {target.predictedMediaSegment === null ? 'no segment' : `segment ${target.predictedMediaSegment + 1}`}.
          </p>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <TrialCard
          kind="cold"
          title="Cold seek (fresh player)"
          view={coldView}
          measurement={cold}
          mediaSequence={mediaSequence}
          hostRef={hostRef(coldId)}
          tone="cyan"
        />
        <TrialCard
          kind="warm"
          title="Warm seek (all segments parsed)"
          view={warmView}
          measurement={warm}
          mediaSequence={mediaSequence}
          hostRef={hostRef(warmId)}
          tone="emerald"
        />
      </div>

      <div className="exp-card grid gap-2" data-testid="f4-comparison">
        <h4 className="eyebrow m-0">Side by side</h4>
        <ComparisonRow
          testId="f4-compare-segment"
          layer="player"
          label="selected segment"
          comparison={segmentComparison}
          cold={fragPlace(cold.selectedSn, mediaSequence)}
          warm={fragPlace(warm.selectedSn, mediaSequence)}
        />
        <ComparisonRow
          testId="f4-compare-frame"
          layer="observable"
          label="first presented frame mediaTime"
          comparison={frameComparison}
          cold={frameText(cold.firstFrameMediaTime)}
          warm={frameText(warm.firstFrameMediaTime)}
        />
      </div>
    </section>
  );
}

function ComparisonRow(props: {
  readonly testId: string;
  readonly layer: 'player' | 'observable';
  readonly label: string;
  readonly comparison: Comparison;
  readonly cold: string;
  readonly warm: string;
}) {
  return (
    <div className="exp-compare-row" data-testid={props.testId} data-comparison={props.comparison}>
      <EvidenceTag layer={props.layer} />
      <span className="exp-readout-label">{props.label}</span>
      <span className="telemetry">
        cold <b data-testid={`${props.testId}-cold`}>{props.cold}</b> · warm <b data-testid={`${props.testId}-warm`}>{props.warm}</b>
      </span>
      <span className="exp-status" data-comparison={props.comparison} data-testid={`${props.testId}-result`}>
        {COMPARISON_TEXT[props.comparison]}
      </span>
    </div>
  );
}

function TrialCard(props: {
  readonly kind: 'cold' | 'warm';
  readonly title: string;
  readonly view: TrialView | null;
  readonly measurement: SeekMeasurement;
  readonly mediaSequence: number;
  readonly hostRef: (element: HTMLElement | null) => void;
  readonly tone: 'cyan' | 'emerald';
}) {
  const { kind, measurement: m, view } = props;
  const finished = view !== null && view.phase !== 'running';
  return (
    <article className="exp-card grid content-start gap-3" aria-label={props.title} data-testid={`f4-trial-${kind}`}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="eyebrow m-0">{props.title}</h4>
        <span className="telemetry" data-testid={`f4-phase-${kind}`}>
          {trialPhaseText(view)}
        </span>
      </header>
      <TrialVideo hostRef={props.hostRef} testId={`f4-video-${kind}`} tone={props.tone} caption={`${kind} · ${trialPhaseText(view)}`} />
      <Readout layer="player" label="seek stimulus" testId={`f4-stimulus-${kind}`} state={m.stimulus === null ? 'none' : 'recorded'}>
        {m.stimulus === null
          ? view === null
            ? NOT_MEASURED
            : 'not requested yet'
          : `${m.stimulus.targetTime === null ? '?' : m.stimulus.targetTime.toFixed(3)} s by ${m.stimulus.requestedBy}${m.stimulusCount > 1 ? ` (×${m.stimulusCount})` : ''}`}
      </Readout>
      <Readout layer="player" label="selected segment" testId={`f4-selected-${kind}`}>
        {m.stimulus === null ? NOT_MEASURED : fragPlace(m.selectedSn, props.mediaSequence)}
      </Readout>
      <Readout layer="player" label="first fragment loaded after the seek" testId={`f4-loaded-${kind}`}>
        {m.stimulus === null
          ? NOT_MEASURED
          : m.firstLoadedSn !== null
            ? fragPlace(m.firstLoadedSn, props.mediaSequence)
            : finished
              ? 'none (no load after the seek)'
              : NOT_MEASURED}
      </Readout>
      <Readout layer="observable" label="first presented frame mediaTime" testId={`f4-frame-${kind}`}>
        {m.stimulus === null ? NOT_MEASURED : frameText(m.firstFrameMediaTime)}
      </Readout>
    </article>
  );
}

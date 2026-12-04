/**
 * F2 live view (task 16.6; Requirements 9.2, 9.5, 9.6, 20.3).
 *
 * Plays two independent players side by side:
 *
 *   phantom gap       the playlist tags segment 2 `#EXT-X-GAP` while its file is present.
 *   missing segment   the playlist lists segment 2 with no tag and the file is absent (counter-example).
 *
 * Each player has its own `Hls`, `<video>`, Virtual_Loader and virtual file map. The missing segment
 * is absent from its map because `ghostOutputToVfs` omits `null` segments.
 *
 * What is evidence and what is display:
 *  - The labels come from telemetry records and the gating helper: `fragGapSignature` for the phantom
 *    gap and `missingUriSignature` for the missing segment. They never share a record.
 *  - "segment sN requested: K times" comes from the Virtual_Loader hooks of that player. It is `player`
 *    layer context next to the `fragGap` record. It never decides a label.
 *  - The loader diagnostic (`missing URI: ...`) and the error event are read from the player's own
 *    `loader-error` and `hls-event` records.
 *
 * The candidate patch toggle (remove `#EXT-X-GAP`) replays ONLY the phantom player, on the patched
 * output, in a fresh session. The missing-segment player is neither touched nor restarted.
 */
import { useCallback, useMemo, useState } from 'react';
import { applyCandidatePatch, isTypedError } from '@ghost-stream/core';
import type { GhostStreamOutput } from '@ghost-stream/core';
import { useInitialState } from '../../ui/use-initial-state';
import { useWorkbench } from '../../ui/store';
import { signatureStatusFor } from '../../engine/evidence';
import { fragGapSignature, missingUriSignature } from '../../telemetry/signatures';
import { useTelemetryRecords } from '../../telemetry/react';
import type { TelemetryRecord } from '../../telemetry/types';
import { getExperimentModel, isExperimentModelError } from '../model';
import type { CaseModel } from '../model';
import type { ExperimentViewProps } from '../views';
import { casePlayerIds } from './ids';
import { fmtErrors, fmtEvents, readPlayer } from './measure';
import { Readout, RunBar, TrialVideo, ViewMessage, trialPhaseText } from './shared';
import { streamOf } from './streams';
import type { TrialStream } from './streams';
import { useExperimentSessions } from './use-experiment-sessions';
import { useRunControl } from './use-run-control';
import type { TrialView } from './runner';

const PHANTOM_CASE = 'phantom-gap';
const MISSING_CASE = 'missing-segment';
const NOT_MEASURED = 'not measured';

/** `s2.m4s` of the first segment matching `pick`, or `null`. */
const segmentFile = (output: GhostStreamOutput, pick: (index: number) => boolean): string | null => {
  const index = output.segmentFileNames.findIndex((_, i) => pick(i));
  return index < 0 ? null : (output.segmentFileNames[index] ?? null);
};

/** The request count of one file of one stream, from the loader hooks. */
const countFor = (view: TrialView | null, stream: TrialStream | null, file: string | null): number | null =>
  view === null || stream === null || file === null ? null : (view.requests[`${stream.dir}/${file}`] ?? 0);

const timesText = (count: number): string => `${count} ${count === 1 ? 'time' : 'times'}`;

export function F2View(_props: ExperimentViewProps) {
  const initial = useInitialState();
  const runtime = useWorkbench((s) => s.runtime);
  const sessions = useExperimentSessions();
  const { runner, trialView, hostRef, hostFor } = sessions;
  const run = useRunControl(sessions, runtime);

  const phantomId = casePlayerIds('F2', PHANTOM_CASE)[0]!;
  const missingId = casePlayerIds('F2', MISSING_CASE)[0]!;

  const model = useMemo(
    () => (initial.status === 'ready' ? getExperimentModel('F2', initial.state.donors) : null),
    [initial],
  );
  const cases = useMemo(() => {
    if (model === null || isExperimentModelError(model)) return null;
    const phantom = model.cases.find((c) => c.caseId === PHANTOM_CASE);
    const missing = model.cases.find((c) => c.caseId === MISSING_CASE);
    return phantom !== undefined && missing !== undefined ? { phantom, missing } : null;
  }, [model]);

  const [patched, setPatched] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  /** The stream each player was last opened with, so the readouts name the right file. */
  const [streams, setStreams] = useState<{ phantom: TrialStream | null; missing: TrialStream | null }>({
    phantom: null,
    missing: null,
  });

  const ownRecords = useCallback((r: TelemetryRecord) => r.playerId === phantomId || r.playerId === missingId, [phantomId, missingId]);
  const records = useTelemetryRecords(ownRecords);

  const phantomView = trialView(phantomId);
  const missingView = trialView(missingId);

  const buildPhantom = useCallback(
    (usePatch: boolean): TrialStream | string => {
      if (cases === null) return 'The F2 streams are not ready.';
      if (!usePatch) return streamOf(cases.phantom.output, 'f2-phantom');
      const result = applyCandidatePatch(cases.phantom.output, 'F2');
      if (isTypedError(result)) return `The candidate patch could not be applied (${result.kind}).`;
      return streamOf(result.output, 'f2-phantom-patched');
    },
    [cases],
  );

  const openPhantom = useCallback(
    async (stream: TrialStream) => {
      setStreams((s) => ({ ...s, phantom: stream }));
      return runner.open({
        playerId: phantomId,
        runtime,
        vfs: stream.vfs,
        playlistUrl: stream.playlistUrl,
        host: hostFor(phantomId),
        label: 'F2 phantom-gap player',
      });
    },
    [runner, phantomId, runtime, hostFor],
  );

  const onRun = useCallback(async () => {
    if (cases === null) return;
    setReplayError(null);
    const token = run.begin();
    const phantomStream = buildPhantom(patched);
    if (typeof phantomStream === 'string') {
      run.settle(token, []);
      setReplayError(phantomStream);
      return;
    }
    const missingStream = streamOf(cases.missing.output, 'f2-missing');
    setStreams({ phantom: phantomStream, missing: missingStream });
    const results = await Promise.all([
      openPhantom(phantomStream),
      runner.open({
        playerId: missingId,
        runtime,
        vfs: missingStream.vfs,
        playlistUrl: missingStream.playlistUrl,
        host: hostFor(missingId),
        label: 'F2 missing-segment player',
      }),
    ]);
    run.settle(token, results);
  }, [cases, run, buildPhantom, patched, openPhantom, runner, missingId, runtime, hostFor]);

  /** Replays ONLY the phantom player. The missing-segment player keeps its session and records. */
  const onTogglePatch = useCallback(async () => {
    const next = !patched;
    setPatched(next);
    setReplayError(null);
    if (run.opening || runner.trial(phantomId) === null) return; // applies at the next Run
    const stream = buildPhantom(next);
    if (typeof stream === 'string') {
      setReplayError(stream);
      return;
    }
    runner.destroy(phantomId);
    const result = await openPhantom(stream);
    if (!result.ok && result.error.kind !== 'cancelled') setReplayError(result.error.message);
  }, [patched, run.opening, runner, phantomId, buildPhantom, openPhantom]);

  const unavailable =
    initial.status === 'error'
      ? 'The donors did not load, so there is nothing to play.'
      : model !== null && isExperimentModelError(model)
        ? `Could not build F2 (${model.caseId}) at the ${model.stage} step.`
        : null;

  return (
    <section className="exp-live grid gap-4" aria-label="F2 live players" data-testid="f2-view" data-phase={run.phase}>
      <header className="grid gap-2">
        <h3 className="eyebrow m-0">Live players: phantom gap and missing segment</h3>
        <p className="m-0 text-xs leading-snug text-ink-dim">
          Two independent players on two different streams. The label of each case comes from a recorded player event,
          never from the playlist.
        </p>
      </header>

      <RunBar
        prefix="f2"
        run={run}
        ready={cases !== null}
        onRun={() => void onRun()}
        runtimeNote={`hls.js ${runtime}`}
      >
        <button
          type="button"
          className="patch-toggle"
          aria-pressed={patched}
          data-testid="f2-patch-toggle"
          disabled={cases === null || run.opening}
          onClick={() => void onTogglePatch()}
        >
          <span className="patch-toggle-track" aria-hidden="true">
            <span className="patch-toggle-thumb" />
          </span>
          <span className="flex flex-col items-start text-left leading-tight">
            <span className="text-sm font-semibold text-ink">Remove #EXT-X-GAP (phantom player only)</span>
            <span className="telemetry">{patched ? 'patched output selected' : 'broken output selected'}</span>
          </span>
        </button>
      </RunBar>

      {unavailable !== null ? <ViewMessage testId="f2-unavailable" error>{unavailable}</ViewMessage> : null}
      {run.error !== null ? (
        <ViewMessage testId="f2-error" error>
          {run.error}
        </ViewMessage>
      ) : null}
      {replayError !== null ? (
        <ViewMessage testId="f2-replay-error" error>
          {replayError}
        </ViewMessage>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <PhantomCard
          model={cases?.phantom ?? null}
          view={phantomView}
          stream={streams.phantom}
          patched={patched}
          records={records}
          playerId={phantomId}
          hostRef={hostRef(phantomId)}
          phase={run.phase}
        />
        <MissingCard
          model={cases?.missing ?? null}
          view={missingView}
          stream={streams.missing}
          records={records}
          playerId={missingId}
          hostRef={hostRef(missingId)}
          phase={run.phase}
        />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------

interface CardProps {
  readonly model: CaseModel | null;
  readonly view: TrialView | null;
  readonly stream: TrialStream | null;
  readonly records: readonly TelemetryRecord[];
  readonly playerId: string;
  readonly hostRef: (element: HTMLElement | null) => void;
  readonly phase: string;
}

const requestsList = (view: TrialView): string => {
  const entries = Object.entries(view.requests);
  return entries.length === 0
    ? 'none yet'
    : entries.map(([path, n]) => `${path.slice(path.lastIndexOf('/') + 1)} ×${n}`).join(' · ');
};

function PhantomCard(props: CardProps & { readonly patched: boolean }) {
  const { model, view, stream, records, playerId } = props;
  const readout = useMemo(() => readPlayer(records, playerId), [records, playerId]);
  const measured = view !== null;
  const status = useMemo(
    () =>
      signatureStatusFor(records, fragGapSignature, {
        playerIds: [playerId],
        runtimeVersion: view?.runtimeVersion,
        structurallyPresent: !props.patched,
        neutralLabel: 'fragGap not observed (patched output)',
      }),
    [records, playerId, view?.runtimeVersion, props.patched],
  );
  const file = model === null ? null : segmentFile(model.output, (i) => model.output.playlist.segments[i]?.gap === true);
  const count = countFor(view, stream, file);
  const gapEvents =
    readout.errors.filter((e) => e.details === 'fragGap').length +
    (readout.events.find((e) => e.name === 'hlsFragGap')?.count ?? 0);
  const finished = view !== null && view.phase !== 'running';

  return (
    <article className="exp-card grid content-start gap-3" aria-label="Phantom gap player" data-testid="f2-case-phantom">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="eyebrow m-0">Phantom gap {props.patched ? '· patched' : ''}</h4>
        <span className="telemetry" data-testid="f2-phase-phantom">
          {trialPhaseText(view)}
        </span>
      </header>
      <TrialVideo
        hostRef={props.hostRef}
        testId="f2-video-phantom"
        tone={props.patched ? 'emerald' : 'cyan'}
        caption={`phantom · ${props.patched ? 'patched · ' : ''}${trialPhaseText(view)}`}
      />
      <p
        className="exp-claim"
        data-testid="f2-label-phantom"
        data-reproduced={status.reproduced}
        data-measured={measured}
      >
        {measured ? status.label : NOT_MEASURED}
      </p>
      <Readout layer="player" label="fragGap event" testId="f2-fraggap-phantom" state={gapEvents > 0 ? 'recorded' : 'none'}>
        {!measured ? NOT_MEASURED : gapEvents > 0 ? `recorded ×${gapEvents}` : finished ? 'none recorded (run finished)' : 'none recorded so far'}
      </Readout>
      <Readout layer="player" label={file === null ? 'tagged segment requests' : `segment ${file.replace('.m4s', '')} requested`} testId="f2-requests-phantom">
        {count === null
          ? NOT_MEASURED
          : `${timesText(count)}${finished ? '' : ' so far'}`}
      </Readout>
      <p className="telemetry m-0" data-testid="f2-requests-all-phantom">
        loader requests (display only): {view === null ? NOT_MEASURED : requestsList(view)}
      </p>
      <Readout layer="player" label="hls.js events" testId="f2-events-phantom">
        {measured ? fmtEvents(readout) : NOT_MEASURED}
      </Readout>
      <Readout layer="observable" label="presented mediaTime" testId="f2-mediatime-phantom">
        {readout.mediaTime.latest === null
          ? readout.mediaTime.unavailable
            ? 'unavailable (no requestVideoFrameCallback)'
            : NOT_MEASURED
          : `${readout.mediaTime.latest.toFixed(3)} s`}
      </Readout>
    </article>
  );
}

function MissingCard(props: CardProps) {
  const { model, view, stream, records, playerId } = props;
  const readout = useMemo(() => readPlayer(records, playerId), [records, playerId]);
  const measured = view !== null;
  const status = useMemo(
    () =>
      signatureStatusFor(records, missingUriSignature, {
        playerIds: [playerId],
        runtimeVersion: view?.runtimeVersion,
        structurallyPresent: true,
      }),
    [records, playerId, view?.runtimeVersion],
  );
  const file = model === null ? null : segmentFile(model.output, (i) => model.output.mediaSegments[i] === null);
  const count = countFor(view, stream, file);
  const diagnostics = records.flatMap((r) => (r.playerId === playerId && r.kind === 'loader-error' ? [r.diagnostic] : []));
  const finished = view !== null && view.phase !== 'running';

  return (
    <article className="exp-card grid content-start gap-3" aria-label="Missing segment player" data-testid="f2-case-missing">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="eyebrow m-0">Missing segment (counter-example)</h4>
        <span className="telemetry" data-testid="f2-phase-missing">
          {trialPhaseText(view)}
        </span>
      </header>
      <TrialVideo hostRef={props.hostRef} testId="f2-video-missing" tone="crimson" caption={`missing · ${trialPhaseText(view)}`} />
      <p
        className="exp-claim"
        data-testid="f2-label-missing"
        data-reproduced={status.reproduced}
        data-measured={measured}
      >
        {measured ? status.label : NOT_MEASURED}
      </p>
      <Readout layer="player" label="loader diagnostic" testId="f2-diagnostic-missing" state={diagnostics.length > 0 ? 'recorded' : 'none'}>
        {!measured ? NOT_MEASURED : diagnostics.length > 0 ? diagnostics[0]! : finished ? 'none recorded (run finished)' : 'none recorded so far'}
      </Readout>
      <Readout layer="player" label="hls.js error event" testId="f2-error-event-missing">
        {measured ? fmtErrors(readout) : NOT_MEASURED}
      </Readout>
      <Readout layer="player" label={file === null ? 'missing segment requests' : `segment ${file.replace('.m4s', '')} requested`} testId="f2-requests-missing">
        {count === null ? NOT_MEASURED : `${timesText(count)}${finished ? '' : ' so far'}`}
      </Readout>
      <p className="telemetry m-0" data-testid="f2-requests-all-missing">
        loader requests (display only): {view === null ? NOT_MEASURED : requestsList(view)}
      </p>
      <Readout layer="player" label="hls.js events" testId="f2-events-missing">
        {measured ? fmtEvents(readout) : NOT_MEASURED}
      </Readout>
    </article>
  );
}

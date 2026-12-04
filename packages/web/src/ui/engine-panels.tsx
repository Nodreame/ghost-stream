/**
 * Comparison engine readouts (task 16.3; Requirements 18.9, 18.11, 18.12, 8.5, 8.6, 21.4).
 *
 *  - `EngineStatusLine`  hero status line: engine phase, runtime, live mediaTime per side.
 *  - `SideStatus`        compact chamber row: phase, runtime, mediaTime, F1 label.
 *  - `SideEvidencePresence` which evidence layers have records for one side.
 *  - `BeforeAfter`       broken-run versus patched-run readout, from player-layer records only.
 *
 * Honesty rules: the F1 label comes from `f1StatusFor`, which uses the gating helper on collector
 * records. A patched run with data and no hole reads "no buffered hole observed", never "fixed".
 * Every claim carries an Evidence_Layer tag.
 */
import { useMemo } from 'react';
import { EvidenceTag } from './evidence-legend';
import { useWorkbench } from './store';
import { useEngineHandle } from '../engine/react';
import { describeRun, evidencePresence, f1StatusFor, latestMediaTime, summarizeRun } from '../engine/evidence';
import type { RunSummary } from '../engine/evidence';
import type { EnginePhase, SideId, SidePhase } from '../engine/types';
import { LEFT_PLAYER_ID, RIGHT_PLAYER_ID, useTelemetryRecords } from '../telemetry/react';
import { useSources } from '../sources';

/** Diff label shown next to the patch indicator (the single-variable F1 candidate patch). */
export const PATCH_DIFF_LABEL = '+ #EXT-X-DISCONTINUITY before segment 2';

const PLAYER_ID: Readonly<Record<SideId, string>> = { left: LEFT_PLAYER_ID, right: RIGHT_PLAYER_ID };

export const SIDE_PHASE_TEXT: Readonly<Record<SidePhase, string>> = {
  idle: 'no signal',
  'loading-runtime': 'loading runtime',
  starting: 'starting',
  playing: 'playing',
  'needs-tap': 'tap to start',
  ended: 'ended',
  error: 'error',
};

export const ENGINE_PHASE_TEXT: Readonly<Record<EnginePhase, string>> = {
  idle: 'engine idle',
  'waiting-for-streams': 'waiting for streams',
  'loading-runtime': 'loading runtime',
  running: 'both players running',
  finished: 'both players finished',
  error: 'engine error',
};

const fmtTime = (value: number | null): string => (value === null ? '—' : `${value.toFixed(3)} s`);

export function EngineStatusLine() {
  const { view } = useEngineHandle();
  const selectedRuntime = useWorkbench((s) => s.runtime);
  const records = useTelemetryRecords();
  const left = latestMediaTime(records, LEFT_PLAYER_ID);
  const right = latestMediaTime(records, RIGHT_PLAYER_ID);
  const runtime = view.runtimeVersion ?? selectedRuntime;
  const live = view.phase === 'running';
  return (
    <div className="engine-status" data-testid="engine-status" data-engine-phase={view.phase}>
      <span className="engine-dot" data-live={live} aria-hidden="true" />
      <span className="telemetry" data-testid="engine-phase">
        {ENGINE_PHASE_TEXT[view.phase]}
      </span>
      <span className="chip" data-testid="engine-runtime">
        hls.js {runtime}
      </span>
      <span className="telemetry" data-testid="engine-mediatime">
        left <b data-testid="hero-mediatime-left">{fmtTime(left)}</b> · right{' '}
        <b data-testid="hero-mediatime-right">{fmtTime(right)}</b> <EvidenceTag layer="observable" />
      </span>
      {view.message !== null ? (
        <span
          className={view.phase === 'error' ? 'engine-message engine-message-error' : 'engine-message'}
          role={view.phase === 'error' ? 'alert' : 'status'}
          data-testid="engine-message"
        >
          {view.message}
        </span>
      ) : null}
    </div>
  );
}

export function SideStatus({ side }: { readonly side: SideId }) {
  const { view, tapToStart } = useEngineHandle();
  const sources = useSources();
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const records = useTelemetryRecords();
  const state = view[side];
  const playerId = PLAYER_ID[side];

  const structurallyPresent =
    side === 'left'
      ? (state.stream ?? sources.kind) !== 'dropped-folder'
      : (state.stream ?? (patchApplied ? 'ghost-patched' : 'ghost-broken')) === 'ghost-broken';
  const f1 = useMemo(
    () =>
      f1StatusFor(records, {
        playerId,
        runtimeVersion: state.runtimeVersion ?? undefined,
        structurallyPresent,
      }),
    [records, playerId, state.runtimeVersion, structurallyPresent],
  );
  const mediaTime = latestMediaTime(records, playerId);

  return (
    <div className="side-status side-status-compact" data-testid={`side-status-${side}`} data-phase={state.phase}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="phase-badge" data-phase={state.phase} data-testid={`phase-${side}`}>
          {state.phase === 'playing' ? <span className="engine-dot" data-live="true" aria-hidden="true" /> : null}
          {SIDE_PHASE_TEXT[state.phase]}
        </span>
        {state.runtimeVersion !== null ? (
          <span className="chip" data-testid={`side-runtime-${side}`}>
            hls.js {state.runtimeVersion}
          </span>
        ) : null}
        <span className="telemetry" data-testid={`side-mediatime-line-${side}`}>
          mediaTime <b data-testid={`side-mediatime-${side}`}>{fmtTime(mediaTime)}</b>
        </span>
        <span
          className="f1-badge"
          data-testid={`f1-status-${side}`}
          data-reproduced={f1.reproduced}
          title="F1 timeline hole [2.00, 3.25). Labeled reproduced only when a player or observable record matches."
        >
          F1: {f1.label}
        </span>
        {f1.reproduced
          ? f1.layers.map((layer) => <EvidenceTag key={layer} layer={layer} testId={`f1-evidence-${side}-${layer}`} />)
          : null}
      </div>
      {state.message !== null ? (
        <p
          className={state.phase === 'error' ? 'engine-message engine-message-error m-0' : 'engine-message m-0'}
          role={state.phase === 'error' ? 'alert' : 'status'}
          data-testid={`side-message-${side}`}
        >
          {state.message}
        </p>
      ) : null}
      {state.phase === 'needs-tap' ? (
        <button type="button" className="btn-ghost" data-testid={`tap-to-start-${side}`} onClick={() => tapToStart(side)}>
          Tap to start
        </button>
      ) : null}
    </div>
  );
}

/**
 * Which evidence layers have records for one side (from the collector). Rendered in the readouts
 * row below the live spine, so the compact `SideStatus` under each monitor stays short.
 */
export function SideEvidencePresence({ side }: { readonly side: SideId }) {
  const records = useTelemetryRecords();
  const playerId = PLAYER_ID[side];
  const presence = useMemo(() => evidencePresence(records, playerId), [records, playerId]);
  return (
    <p className="telemetry m-0 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid={`evidence-presence-${side}`}>
      <span>
        <EvidenceTag layer="structural" /> analysis
      </span>
      <span data-testid={`presence-player-${side}`} data-count={presence.player}>
        <EvidenceTag layer="player" /> {presence.player === 0 ? 'none recorded' : `${presence.player} recorded`}
      </span>
      <span data-testid={`presence-observable-${side}`} data-count={presence.observable}>
        <EvidenceTag layer="observable" />{' '}
        {presence.observableUnavailable
          ? 'unavailable'
          : presence.observable === 0
            ? 'none recorded'
            : `${presence.observable} recorded`}
      </span>
    </p>
  );
}

/** Broken versus patched right-player runs, measured from `buffered` records (player layer). */
export function BeforeAfter() {
  const { view } = useEngineHandle();
  const records = useTelemetryRecords({ playerId: RIGHT_PLAYER_ID });
  const rightStream = view.right.stream;
  const liveVariant = rightStream === 'ghost-patched' ? 'patched' : rightStream === 'ghost-broken' ? 'broken' : null;
  const liveRunning = view.right.phase === 'playing' || view.right.phase === 'starting';
  const live: RunSummary | null = useMemo(
    () =>
      liveVariant === null
        ? null
        : summarizeRun(records, {
            playerId: RIGHT_PLAYER_ID,
            variant: liveVariant,
            runtimeVersion: view.right.runtimeVersion,
          }),
    [records, liveVariant, view.right.runtimeVersion],
  );
  const broken = liveVariant === 'broken' ? live : view.savedRuns.broken;
  const patched = liveVariant === 'patched' ? live : view.savedRuns.patched;
  return (
    <div className="before-after" data-testid="before-after">
      <div className="flex items-center justify-between gap-2">
        <span className="card-title">Before and after</span>
        <EvidenceTag layer="player" />
      </div>
      <p className="telemetry m-0" data-testid="before-after-broken" data-has-hole={broken !== null && broken.holes.length > 0}>
        broken: <b>{describeRun(broken, liveVariant === 'broken' && liveRunning)}</b>
      </p>
      <p className="telemetry m-0" data-testid="before-after-patched" data-has-hole={patched !== null && patched.holes.length > 0}>
        patched: <b>{describeRun(patched, liveVariant === 'patched' && liveRunning)}</b>
      </p>
      <p className="telemetry m-0 text-ink-faint">Observed buffered ranges only. Not a proof of a fix.</p>
    </div>
  );
}

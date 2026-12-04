/**
 * Live lanes region (tasks 16.4, 22.3; Requirements 18.4, 21.2, 31.6). A full-width 4-Vertebrae
 * X-Ray Timeline Spine (`XraySpine`) sits above the fold. The detailed four lanes live in the
 * collapsed `live-lanes-drawer`. Each lane is shown for both players (left = CONFIDENTIAL sample,
 * right = Ghost Donor):
 *
 *   Playlist expected          structural   cumulative EXTINF boundaries
 *   Container sampled          structural   tfdt starts and structural holes
 *   Buffered ranges and holes  player       from `buffered` records
 *   Player presented           observable   `requestVideoFrameCallback().mediaTime` trace
 *
 * Structural lanes come from Core analyses (`conduit/model.ts`). The two live lanes come from the
 * shared Telemetry_Collector and are empty until a real observation arrives. Nothing here
 * synthesizes a measurement. The wrapper test ids (`lane-expected`, ...) predate this task and are kept.
 */
import { useMemo } from 'react';
import { EvidenceTag } from './evidence-legend';
import { SAMPLE_LABEL } from '../app-data';
import { BufferedLane, MediaTimeLane, TelemetryReadout } from '../conduit/live-parts';
import { XraySpine } from '../conduit/xray-spine';
import { useWorkbench } from './store';
import { fmtS } from '../conduit/format';
import { useConduitModels, usePrefersReducedMotion } from '../conduit/hooks';
import { LANE_TITLES } from '../conduit/model';
import type { ConduitModel } from '../conduit/model';
import { buildLivePlayerModel } from '../conduit/presented';
import { LEFT_PLAYER_ID, RIGHT_PLAYER_ID, useTelemetryRecords } from '../telemetry/react';

const PLAYERS = [
  { id: LEFT_PLAYER_ID, label: `Original · ${SAMPLE_LABEL}`, source: 'sample' },
  { id: RIGHT_PLAYER_ID, label: 'Ghost Donor', source: 'ghost' },
] as const;

function Skeleton() {
  return <div className="lane-skeleton" aria-hidden="true" />;
}

const list = (values: readonly number[]): string => values.map(fmtS).join(' · ');

function StructuralCell(props: { readonly model: ConduitModel | null; readonly lane: 'expected' | 'sampled' }) {
  const { model, lane } = props;
  if (model === null) return <Skeleton />;
  if (lane === 'expected') {
    return (
      <p className="cx-readout m-0">
        boundaries <b>{list(model.segments.map((s) => s.expected.endS))}</b>
      </p>
    );
  }
  const starts = model.segments.map((s) => s.sampled.find((t) => t.trackId === model.primaryTrackId)?.startS ?? null);
  return (
    <div className="grid gap-0.5">
      <p className="cx-readout m-0">
        tfdt starts <b>{starts.map((v) => (v === null ? '—' : fmtS(v))).join(' · ')}</b>
      </p>
      {model.holes.length === 0 ? (
        <p className="cx-readout m-0">no structural hole</p>
      ) : (
        model.holes.map((hole) => (
          <p key={hole.segmentIndex} className="cx-readout cx-crimson m-0">
            {fmtS(hole.durationS)} s hole <b>{hole.rangeText}</b>
            {hole.bridgedBy === 'patch' ? ' · bridged by patch (structural)' : null}
          </p>
        ))
      )}
    </div>
  );
}

export function LiveLanes() {
  const models = useConduitModels();
  const records = useTelemetryRecords();
  const reduced = usePrefersReducedMotion();
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const live = useMemo(
    () => PLAYERS.map((p) => ({ ...p, model: buildLivePlayerModel(records, p.id) })),
    [records],
  );
  const observing = records.some(
    (r) => r.layer !== 'structural' && (r.playerId === LEFT_PLAYER_ID || r.playerId === RIGHT_PLAYER_ID),
  );
  const axisEndS = Math.max(models.sample?.axisEndS ?? 0, models.ghost?.axisEndS ?? 0, 1);
  const lanes: ReadonlyArray<{ id: string; title: string; hint?: string; layer: 'structural' | 'player' | 'observable' }> = [
    { id: 'expected', title: LANE_TITLES.expected, hint: 'cumulative EXTINF', layer: 'structural' },
    { id: 'sampled', title: LANE_TITLES.sampled, hint: 'tfdt + sample durations', layer: 'structural' },
    { id: 'buffered', title: 'Buffered ranges and holes', layer: 'player' },
    { id: 'presented', title: LANE_TITLES.presented, hint: 'mediaTime', layer: 'observable' },
  ];
  return (
    <section
      aria-labelledby="live-lanes-title"
      data-testid="live-lanes"
      data-reduced-motion={reduced}
      className="lanes-panel p-3"
    >
      <XraySpine
        model={models.ghost}
        patched={patchApplied}
        axisEndS={axisEndS}
        players={live.map((p) => p.model)}
        reduced={reduced}
        heading={
          <div className="flex items-center gap-3">
            <h2 id="live-lanes-title" className="section-title">
              Live lanes
            </h2>
            <span className="telemetry" data-testid="live-lanes-state" data-observing={observing}>
              {observing ? 'observing playback' : 'awaiting playback'}
            </span>
          </div>
        }
      />
      <details className="inspector-drawer" data-testid="live-lanes-drawer">
        <summary>Inspect lane readouts</summary>
        <div className="inspector-body">
      <ol className="m-0 mt-3 grid list-none gap-2 p-0">
        {lanes.map((lane) => (
          <li key={lane.id} className="lane" data-testid={`lane-${lane.id}`} data-layer={lane.layer}>
            <div className="lane-head">
              <span className="text-xs text-ink-dim">
                {lane.title}
                {lane.hint !== undefined ? <span className="text-ink-faint"> ({lane.hint})</span> : null}
              </span>
              <EvidenceTag layer={lane.layer} />
            </div>
            <div className="cx-players mt-2">
              {live.map((player) => (
                <div
                  key={player.id}
                  className="cx-player grid gap-1"
                  data-player={player.id}
                  data-testid={`lane-${lane.id}-${player.id}`}
                >
                  <span className="cx-player-label">{player.label}</span>
                  {lane.id === 'expected' || lane.id === 'sampled' ? (
                    <StructuralCell model={player.source === 'sample' ? models.sample : models.ghost} lane={lane.id} />
                  ) : lane.id === 'buffered' ? (
                    <BufferedLane model={player.model} axisEndS={axisEndS} reduced={reduced} />
                  ) : (
                    <MediaTimeLane model={player.model} />
                  )}
                </div>
              ))}
            </div>
          </li>
        ))}
      </ol>
      <div className="cx-players mt-3" data-testid="live-readouts">
        {live.map((player) => (
          <div key={player.id} className="cx-player" data-player={player.id}>
            <span className="cx-player-label">{player.label}</span>
            <TelemetryReadout model={player.model} />
          </div>
        ))}
      </div>
        </div>
      </details>
    </section>
  );
}

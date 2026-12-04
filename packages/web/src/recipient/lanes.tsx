/**
 * Live view of the two recipient players (task 17.1; Requirements 22.3, 21.2).
 *
 * Only real player elements and live readouts. The readouts come from Telemetry_Collector records of
 * this recipient's own two player ids, so before the replay they are empty and say so. Each lane is
 * tagged with its Evidence_Layer. Nothing in this module reads a Sender_Expectation or a Comparator.
 */
import { useMemo } from 'react';
import type { RefObject } from 'react';
import { BufferedLane, MediaTimeLane, TelemetryReadout } from '../conduit/live-parts';
import { usePrefersReducedMotion } from '../conduit/hooks';
import { buildLivePlayerModel } from '../conduit/presented';
import { useTelemetryRecords } from '../telemetry/react';
import { EvidenceTag } from '../ui/evidence-legend';
import { RECIPIENT_BROKEN_PLAYER_ID, RECIPIENT_PATCHED_PLAYER_ID } from './ids';
import type { ReplaySide, ReplayStatus, SideOutcome } from './types';
import '../conduit/conduit.css';
import './recipient.css';

const SIDES = [
  { side: 'broken', playerId: RECIPIENT_BROKEN_PLAYER_ID, label: 'Broken stream', slot: 'crimson' },
  { side: 'patched', playerId: RECIPIENT_PATCHED_PLAYER_ID, label: 'Patched stream', slot: 'cyan' },
] as const satisfies ReadonlyArray<{ side: ReplaySide; playerId: string; label: string; slot: string }>;

const OUTCOME_TEXT: Readonly<Record<SideOutcome, string>> = {
  pending: 'not finished',
  ended: 'ended',
  failed: 'could not play',
  skipped: 'no stream (no Candidate_Patch applies)',
};

export function ReplayVideos(props: {
  readonly status: ReplayStatus;
  readonly refs: { readonly broken: RefObject<HTMLVideoElement | null>; readonly patched: RefObject<HTMLVideoElement | null> };
}) {
  return (
    <div className="rc-videos" data-testid="recipient-videos">
      {SIDES.map(({ side, label, slot }) => (
        <div key={side} className={`video-slot video-slot-${slot}`} data-testid={`recipient-slot-${side}`}>
          <video
            ref={props.refs[side]}
            data-testid={`recipient-video-${side}`}
            aria-label={`${label} (recipient replay)`}
            muted
            playsInline
            controls
            preload="none"
          />
          <span className="video-slot-caption" data-testid={`recipient-caption-${side}`}>
            {label.toLowerCase()} · {props.status.started ? OUTCOME_TEXT[props.status[side]] : 'waiting to start'}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ReplayLanes() {
  const records = useTelemetryRecords();
  const reduced = usePrefersReducedMotion();
  const models = useMemo(() => SIDES.map((s) => ({ ...s, model: buildLivePlayerModel(records, s.playerId) })), [records]);
  return (
    <section aria-labelledby="recipient-lanes-title" className="rc-panel" data-testid="recipient-lanes">
      <h3 id="recipient-lanes-title" className="card-title">
        Live readouts
      </h3>
      <div className="cx-players mt-2">
        {models.map(({ side, playerId, label, model }) => (
          <div key={side} className="cx-player rc-player grid gap-2" data-side={side} data-testid={`recipient-lane-${side}`}>
            <span className="cx-player-label">{label}</span>
            <div className="grid gap-1">
              <div className="flex items-center gap-2">
                <span className="text-xs text-ink-dim">Buffered ranges and holes</span>
                <EvidenceTag layer="player" />
              </div>
              <BufferedLane model={model} axisEndS={1} reduced={reduced} />
            </div>
            <div className="grid gap-1">
              <div className="flex items-center gap-2">
                <span className="text-xs text-ink-dim">Player presented (mediaTime)</span>
                <EvidenceTag layer="observable" />
              </div>
              <MediaTimeLane model={model} />
            </div>
            <TelemetryReadout model={{ ...model, playerId }} />
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * Live lane parts (task 16.4): the buffered-ranges lane, the mediaTime trace, and the numeric
 * telemetry readout, for one player each. All values come from `LivePlayerModel`, which is built
 * from Telemetry_Collector records only. When no record exists the part renders an explicit empty
 * state and never a placeholder number.
 */
import { EvidenceTag } from '../ui/evidence-legend';
import { fmtS } from './format';
import { NO_OBSERVATION_TEXT } from './presented';
import type { LivePlayerModel } from './presented';

const dash = (value: number | null): string => (value === null ? '—' : fmtS(value));

export function BufferedLane(props: {
  readonly model: LivePlayerModel;
  readonly axisEndS: number;
  readonly reduced: boolean;
}) {
  const { model, reduced } = props;
  const buffered = model.buffered;
  if (buffered === null) {
    return (
      <p className="cx-note" data-testid={`buffered-empty-${model.playerId}`}>
        no buffered sample yet
      </p>
    );
  }
  const axisEndS = Math.max(
    props.axisEndS,
    ...buffered.ranges.map(([, end]) => end),
    buffered.currentTime ?? 0,
  );
  const at = (s: number): number => (axisEndS <= 0 ? 0 : Math.min(100, Math.max(0, (s / axisEndS) * 100)));
  return (
    <div className="grid gap-1" data-testid={`buffered-lane-${model.playerId}`}>
      <div className="cx-track" style={{ height: '0.9rem', overflow: 'visible' }}>
        {buffered.ranges.map(([start, end]) => (
          <span
            key={`r-${start}-${end}`}
            className="cx-range"
            data-layer="player"
            data-testid={`buffered-range-${model.playerId}`}
            style={{ left: `${at(start)}%`, width: `${Math.max(0.5, at(end) - at(start))}%` }}
          />
        ))}
        {buffered.holes.map((hole) => (
          <span
            key={`h-${hole.startS}-${hole.endS}`}
            className="cx-hole"
            data-layer="player"
            data-pulse={!reduced}
            data-testid={`buffered-hole-${model.playerId}`}
            style={{ left: `${at(hole.startS)}%`, width: `${Math.max(0.5, at(hole.endS) - at(hole.startS))}%` }}
          />
        ))}
        {buffered.currentTime !== null ? (
          <span className="cx-cursor" style={{ left: `${at(buffered.currentTime)}%` }} />
        ) : null}
      </div>
      <ul className="cx-readout m-0 list-none p-0">
        {buffered.ranges.map(([start, end]) => (
          <li key={`t-${start}-${end}`}>
            range <b>{`[${fmtS(start)}, ${fmtS(end)}]`}</b>
          </li>
        ))}
        {buffered.holes.map((hole) => (
          <li key={`l-${hole.startS}-${hole.endS}`} className="cx-crimson" data-testid={`buffered-hole-label-${model.playerId}`}>
            hole <b>{hole.rangeText}</b> · {fmtS(hole.durationS)} s
          </li>
        ))}
      </ul>
    </div>
  );
}

const SPARK_W = 300;
const SPARK_H = 60;

export function MediaTimeLane(props: { readonly model: LivePlayerModel }) {
  const { model } = props;
  if (model.observable === 'unavailable') {
    return (
      <p className="cx-note" data-testid={`mediatime-empty-${model.playerId}`}>
        <span className="cx-badge-unavailable">observable: unavailable</span> requestVideoFrameCallback is missing, so
        no mediaTime is recorded.
      </p>
    );
  }
  if (model.window.length === 0 || model.windowEndT === null) {
    return (
      <p className="cx-note cx-empty" data-testid={`mediatime-empty-${model.playerId}`}>
        {NO_OBSERVATION_TEXT}
      </p>
    );
  }
  const start = model.windowEndT - model.windowMs;
  const values = model.window.map((s) => s.mediaTime);
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi - lo < 1) {
    const mid = (hi + lo) / 2;
    lo = mid - 0.5;
    hi = mid + 0.5;
  }
  const x = (t: number): number => ((t - start) / model.windowMs) * SPARK_W;
  const y = (v: number): number => SPARK_H - 4 - ((v - lo) / (hi - lo)) * (SPARK_H - 8);
  const points = model.window.map((s) => `${x(s.t).toFixed(1)},${y(s.mediaTime).toFixed(1)}`).join(' ');
  const last = model.window[model.window.length - 1]!;
  const jumpsInWindow = model.jumps.filter((j) => j.t >= start);
  return (
    <div className="grid gap-1">
      <svg
        className="cx-spark"
        viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`mediaTime over the last ${Math.round(model.windowMs / 1000)} seconds, ${model.window.length} frames`}
        data-testid={`mediatime-spark-${model.playerId}`}
      >
        <polyline className="cx-spark-line" points={points} />
        {jumpsInWindow.map((j) => (
          <line
            key={j.seq}
            className="cx-spark-jump"
            data-testid={`mediatime-jump-mark-${model.playerId}`}
            x1={x(j.t)}
            x2={x(j.t)}
            y1={0}
            y2={SPARK_H}
          />
        ))}
        <circle cx={x(last.t)} cy={y(last.mediaTime)} r={2.5} fill="var(--color-ink, #e6edf7)" />
      </svg>
      <p className="cx-readout m-0">
        last {Math.round(model.windowMs / 1000)} s · {model.window.length} frames · y {fmtS(lo)}–{fmtS(hi)} s
      </p>
      {model.jumps.length > 0 ? (
        <ul className="cx-readout m-0 list-none p-0" data-testid={`mediatime-jumps-${model.playerId}`}>
          {model.jumps.map((j) => (
            <li key={j.seq} className="cx-crimson" data-layer="observable">
              jump {fmtS(j.fromMediaTime)} → {fmtS(j.toMediaTime)} ({j.deltaS > 0 ? '+' : ''}
              {fmtS(j.deltaS)} s, no stimulus) <EvidenceTag layer="observable" />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function TelemetryReadout(props: { readonly model: LivePlayerModel }) {
  const { model } = props;
  return (
    <p className="cx-readout m-0" data-testid={`readout-${model.playerId}`}>
      mediaTime <b data-testid={`readout-mediatime-${model.playerId}`}>{dash(model.mediaTime)}</b> · buffered end{' '}
      <b data-testid={`readout-buffered-end-${model.playerId}`}>{dash(model.lastBufferedEnd)}</b> · holes{' '}
      <b data-testid={`readout-holes-${model.playerId}`}>{model.buffered === null ? '—' : model.holeCount}</b> · waiting{' '}
      <b data-testid={`readout-waiting-${model.playerId}`}>{model.waitingCount}</b> · runtime{' '}
      <b data-testid={`readout-runtime-${model.playerId}`}>{model.runtimeVersion ?? '—'}</b>{' '}
      {model.observable === 'unavailable' ? (
        <span className="cx-badge-unavailable" data-testid={`readout-unavailable-${model.playerId}`}>
          observable: unavailable
        </span>
      ) : null}
    </p>
  );
}

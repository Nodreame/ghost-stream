/**
 * 4-Vertebrae X-Ray Timeline Spine (task 22.3; Requirements 31.6, 18.4, 21.2).
 *
 * One full-width horizontal axis from 0.0 s to the model's `axisEndS`. Evidence layers stay apart
 * (Architecture Invariant 2):
 *
 *   structural  the vertebrae (one per segment, sized by the container sampled window of the
 *               primary track), the `[2.00, 3.25)` fracture chasm while unpatched, and the emerald
 *               cross-stitches once the patch is selected. All from `ConduitModel`.
 *   observable  the `left` and `right` playhead needles: the latest `requestVideoFrameCallback`
 *               mediaTime per player, from the Telemetry_Collector only. No record, no needle.
 *   player      observed buffered-hole markers per side, only when a `buffered` record reports a hole.
 *
 * Nothing here writes telemetry or derives a needle from a structural value.
 */
import type { CSSProperties, ReactNode } from 'react';
import { EvidenceTag } from '../ui/evidence-legend';
import { fmtRange, fmtS } from './format';
import type { ConduitModel } from './model';
import type { LivePlayerModel } from './presented';
import './surgical.css';

const STITCH = '╳─╳─╳';

export const SPINE_PLAYER_LABEL: Readonly<Record<string, string>> = { left: 'Left', right: 'Right' };

const clampPct = (value: number, axisEndS: number): number =>
  axisEndS <= 0 ? 0 : Math.min(100, Math.max(0, (value / axisEndS) * 100));

const span = (start: number, end: number, axisEndS: number): CSSProperties => ({
  left: `${clampPct(start, axisEndS)}%`,
  width: `${Math.max(0, clampPct(end, axisEndS) - clampPct(start, axisEndS))}%`,
});

export interface XraySpineProps {
  /** Structural model of the Ghost Donor stream, or `null` while it loads. */
  readonly model: ConduitModel | null;
  /** `patchApplied` from the Workbench store. */
  readonly patched: boolean;
  readonly axisEndS: number;
  /** Live models built from Telemetry_Collector records only, one per player. */
  readonly players: readonly LivePlayerModel[];
  readonly reduced: boolean;
  /** Section heading and state badge, shown on the same row as the layer legend. */
  readonly heading?: ReactNode;
}

export function XraySpine({ model, patched, axisEndS, players, reduced, heading }: XraySpineProps) {
  const axisLabel = `Timeline from 0.0 s to ${fmtS(axisEndS)} s`;
  const vertebrae =
    model === null
      ? []
      : model.segments.map((segment) => {
          const item = segment.sampled.find((s) => s.trackId === model.primaryTrackId) ?? segment.sampled[0];
          const present = item !== undefined && item.startS !== null && item.endS !== null;
          return {
            index: segment.index,
            startS: present ? item.startS! : segment.expected.startS,
            endS: present ? item.endS! : segment.expected.endS,
            present,
          };
        });
  const holes = model?.holes ?? [];
  return (
    <div
      className="xray-spine"
      role="group"
      aria-label={`4-vertebrae X-ray timeline spine. ${axisLabel}.`}
      data-testid="xray-spine"
      data-patched={patched ? 'true' : 'false'}
      data-reduced-motion={reduced}
      data-axis-end={axisEndS}
    >
      <div className="xray-head">
        {heading}
        <p className="xray-legend telemetry m-0" data-testid="xray-legend">
          <span>
            <EvidenceTag layer="structural" /> vertebrae and fracture
          </span>
          {players.some((p) => p.buffered !== null && p.buffered.holes.length > 0) ? (
            <span data-testid="spine-observed-legend">
              <EvidenceTag layer="player" /> observed buffered hole{' '}
              {players
                .filter((p) => p.buffered !== null && p.buffered.holes.length > 0)
                .map((p) => `${(SPINE_PLAYER_LABEL[p.playerId] ?? p.playerId).toLowerCase()} ${p.buffered!.holes[0]!.rangeText}`)
                .join(' · ')}
            </span>
          ) : null}
          {players.map((player) => (
            <span key={player.playerId} data-testid={`spine-hint-${player.playerId}`} data-observed={player.mediaTime !== null}>
              <EvidenceTag layer="observable" /> {(SPINE_PLAYER_LABEL[player.playerId] ?? player.playerId).toLowerCase()} needle:{' '}
              {player.mediaTime === null
                ? player.observable === 'unavailable'
                  ? 'unavailable (no requestVideoFrameCallback)'
                  : 'no observation yet'
                : `${fmtS(player.mediaTime)} s`}
            </span>
          ))}
        </p>
      </div>
      <div className="xray-stage">
        <div className="xray-track" data-testid="xray-track" style={{ '--xray-tick': `${100 / Math.max(axisEndS, 1)}%` } as CSSProperties}>
          {model === null ? <div className="lane-skeleton xray-skeleton" aria-hidden="true" /> : null}
          {vertebrae.map((v) => (
            <div
              key={v.index}
              className="xray-vertebra"
              data-layer="structural"
              data-testid={`spine-vertebra-${v.index + 1}`}
              data-present={v.present}
              style={span(v.startS, v.endS, axisEndS)}
            >
              <span className="xray-vertebra-name">Seg {v.index + 1}</span>
              <span className="xray-vertebra-tfdt">{v.present ? `tfdt ${fmtS(v.startS)} s` : 'file absent'}</span>
            </div>
          ))}
          {holes.map((hole) =>
            patched ? (
              <div
                key={hole.segmentIndex}
                className="xray-stitches"
                data-layer="structural"
                data-testid="spine-stitches"
                data-range={hole.rangeText}
                style={span(hole.startS, hole.endS, axisEndS)}
                title={`Emerald cross-stitches over ${hole.rangeText}: the patch inserts #EXT-X-DISCONTINUITY (structural)`}
              >
                <span aria-hidden="true">{STITCH}</span>
              </div>
            ) : (
              <div
                key={hole.segmentIndex}
                className="xray-chasm"
                data-layer="structural"
                data-testid="spine-chasm"
                data-range={hole.rangeText}
                data-pulse={!reduced}
                style={span(hole.startS, hole.endS, axisEndS)}
                title={`Timeline hole ${hole.rangeText} in the container (structural)`}
              >
                <span className="xray-chasm-label">{hole.rangeText}</span>
              </div>
            ),
          )}
          {players.map((player) =>
            player.buffered === null
              ? null
              : player.buffered.holes.map((hole) => (
                  <span
                    key={`${player.playerId}-${hole.startS}-${hole.endS}`}
                    className="xray-observed-hole"
                    data-player={player.playerId}
                    data-layer="player"
                    data-testid={`spine-observed-hole-${player.playerId}`}
                    data-range={hole.rangeText}
                    style={span(hole.startS, hole.endS, axisEndS)}
                    title={`${SPINE_PLAYER_LABEL[player.playerId] ?? player.playerId} observed buffered hole ${fmtRange(hole.startS, hole.endS)} (player)`}
                  />
                )),
          )}
          {players.map((player) =>
            player.mediaTime === null ? null : (
              <div
                key={player.playerId}
                className="xray-needle"
                data-player={player.playerId}
                data-layer="observable"
                data-testid={`spine-needle-${player.playerId}`}
                data-media-time={player.mediaTime}
                style={{ left: `${clampPct(player.mediaTime, axisEndS)}%` }}
              >
                <span className="xray-needle-chip">
                  {player.playerId === 'left' ? 'L' : 'R'} {fmtS(player.mediaTime)} s
                </span>
              </div>
            ),
          )}
        </div>
        <div className="xray-axis" aria-hidden="true">
          <span>0.0 s</span>
          <span>{fmtS(axisEndS)} s</span>
        </div>
      </div>

    </div>
  );
}

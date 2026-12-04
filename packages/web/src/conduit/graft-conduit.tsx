/**
 * GraftConduit: the center chamber content (task 16.4; Requirements 18.1, 18.4, 21.2).
 *
 * Above the fold: the inline Frankenstein Surgical Suture Bridge SVG (`SutureBridge`, structural
 * illustration, task 22.3). Inside the collapsed `conduit-inspector-drawer`, per source (the
 * quarantined sample, the Ghost Donor stream) and per segment, three lanes:
 *
 *   Playlist expected  (structural)  cumulative `EXTINF`
 *   Container sampled  (structural)  `tfdt` + sum of sample durations, holes hatched in crimson
 *   Player presented   (observable)  raw `requestVideoFrameCallback().mediaTime`, from the
 *                                    Telemetry_Collector ONLY. Empty until a real observation
 *                                    exists. Buffered holes ride along as `player` annotations.
 *
 * Structural lanes come from Core (`analyzeBounds`, `trackTimings`, the parsed sample). Nothing
 * here writes telemetry or fabricates a presented value. The patch marker reflects the playlist
 * model only ("bridged by patch" is a structural claim, not an observation).
 */
import { useMemo } from 'react';
import type { CSSProperties } from 'react';
import { EvidenceTag } from '../ui/evidence-legend';
import { useWorkbench } from '../ui/store';
import { SAMPLE_LABEL } from '../app-data';
import { LEFT_PLAYER_ID, RIGHT_PLAYER_ID, useTelemetryRecords } from '../telemetry/react';
import { fmtRange, fmtS } from './format';
import { useConduitModels, usePrefersReducedMotion } from './hooks';
import { LANE_TITLES } from './model';
import type { ConduitModel, ConduitSegment } from './model';
import { NO_OBSERVATION_TEXT, buildPresentedLane } from './presented';
import type { PresentedLane } from './presented';
import { SutureBridge } from './suture-bridge';
import './conduit.css';

/** What may cross the conduit: allowlisted timeline skeleton fields only. */
export const CROSSING_FIELDS = ['EXTINF', 'tfdt', 'sample durations', 'discontinuity / gap flags'] as const;
/** What never crosses. */
export const BLOCKED_FIELDS = ['mdat payload', 'udta / meta boxes', 'filenames', 'CDN URLs'] as const;

const pct = (value: number, axisEndS: number): number =>
  axisEndS <= 0 ? 0 : Math.min(100, Math.max(0, (value / axisEndS) * 100));

const span = (start: number, end: number, axisEndS: number): CSSProperties => ({
  left: `${pct(start, axisEndS)}%`,
  width: `${Math.max(0, pct(end, axisEndS) - pct(start, axisEndS))}%`,
});

export function GraftConduit({ recipeLine }: { readonly recipeLine?: string } = {}) {
  const models = useConduitModels();
  const records = useTelemetryRecords();
  const reduced = usePrefersReducedMotion();
  const axisEndS = Math.max(models.sample?.axisEndS ?? 0, models.ghost?.axisEndS ?? 0);
  const sampleLane = useMemo(
    () => (models.sample === null ? null : buildPresentedLane(models.sample, records, LEFT_PLAYER_ID)),
    [models.sample, records],
  );
  const ghostLane = useMemo(
    () => (models.ghost === null ? null : buildPresentedLane(models.ghost, records, RIGHT_PLAYER_ID)),
    [models.ghost, records],
  );
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const sampleTimescale = primaryTimescale(models.sample);
  const donorTimescale = primaryTimescale(models.ghost);
  return (
    <div className="cx-root" data-testid="graft-conduit" data-reduced-motion={reduced} data-status={models.status}>
      <div className="suture-frame" data-testid="conduit-flow">
        <SutureBridge patched={patchApplied} sampleTimescale={sampleTimescale} donorTimescale={donorTimescale} />
      </div>
      {/* The allowlist and blocklist stay readable by assistive tech and tests; the SVG draws them. */}
      <div className="sr-only">
        <ul data-testid="conduit-crosses">
          {CROSSING_FIELDS.map((item) => (
            <li key={item}>+ {item}</li>
          ))}
        </ul>
        <ul data-testid="conduit-blocked">
          {BLOCKED_FIELDS.map((item) => (
            <li key={item}>× {item}</li>
          ))}
        </ul>
      </div>
      <details className="inspector-drawer" data-testid="conduit-inspector-drawer">
        <summary>Inspect per-segment 3-lane telemetry</summary>
        <div className="inspector-body">
          {recipeLine !== undefined ? (
            <p className="telemetry m-0" data-testid="conduit-recipe">
              {recipeLine}
            </p>
          ) : null}
          {models.status === 'loading' ? (
            <p className="cx-note" data-testid="conduit-lanes-state">
              Structural lanes load with the initial state.
            </p>
          ) : null}
          {models.status === 'error' ? (
            <p className="cx-note cx-crimson" data-testid="conduit-lanes-state">
              Structural lanes unavailable: the initial state did not load.
            </p>
          ) : null}
          {models.sample !== null && sampleLane !== null ? (
            <SourceStrips
              source="sample"
              title={`Original · ${SAMPLE_LABEL}`}
              model={models.sample}
              lane={sampleLane}
              axisEndS={axisEndS}
              reduced={reduced}
            />
          ) : models.sampleError !== null ? (
            <p className="cx-note cx-crimson" data-testid="conduit-sample-error">
              Sample structure unreadable ({models.sampleError.what}).
            </p>
          ) : null}
          {models.ghost !== null && ghostLane !== null ? (
            <SourceStrips
              source="ghost"
              title="Ghost Donor"
              model={models.ghost}
              lane={ghostLane}
              axisEndS={axisEndS}
              reduced={reduced}
            />
          ) : null}
          <PatchLegend model={models.ghost} />
        </div>
      </details>
    </div>
  );
}

/** Timescale of the primary track (first sampled item of the first segment), or `null` when unknown. */
function primaryTimescale(model: ConduitModel | null): number | null {
  if (model === null) return null;
  for (const segment of model.segments) {
    const item = segment.sampled.find((s) => s.trackId === model.primaryTrackId) ?? segment.sampled[0];
    if (item !== undefined) return item.timescale;
  }
  return null;
}

function PatchLegend({ model }: { readonly model: ConduitModel | null }) {
  const marker = model?.patch ?? null;
  if (marker === null) return null;
  return (
    <p className="cx-note" data-testid="conduit-patch-marker-note" data-status={marker.status}>
      <span className="cx-emerald">{marker.tag}</span>{' '}
      {marker.status === 'applied'
        ? `inserted before segment ${marker.segmentIndex + 1} (${marker.field}: ${marker.before} → ${marker.after})`
        : `would be inserted before segment ${marker.segmentIndex + 1} (${marker.field}: ${marker.before} → ${marker.after})`}{' '}
      <EvidenceTag layer="structural" />
    </p>
  );
}

interface SourceStripsProps {
  readonly source: 'sample' | 'ghost';
  readonly title: string;
  readonly model: ConduitModel;
  readonly lane: PresentedLane;
  readonly axisEndS: number;
  readonly reduced: boolean;
}

function presentedState(lane: PresentedLane): string {
  switch (lane.status) {
    case 'empty':
      return NO_OBSERVATION_TEXT;
    case 'unavailable':
      return 'observable: unavailable (requestVideoFrameCallback is missing in this browser)';
    case 'observed':
      return `${lane.sampleCount} presented frames observed · ${lane.unattributed} outside every sampled window`;
  }
}

function SourceStrips({ source, title, model, lane, axisEndS, reduced }: SourceStripsProps) {
  return (
    <section className="cx-source" data-source={source} data-testid={`conduit-source-${source}`} aria-label={title}>
      <h3 className="cx-source-title">{title}</h3>
      <p
        className={`cx-note ${lane.status === 'observed' ? '' : 'cx-empty'}`}
        data-testid={`conduit-${source}-presented-state`}
        data-state={lane.status}
      >
        {LANE_TITLES.presented}: {presentedState(lane)}
      </p>
      <ol className="cx-segments">
        {model.segments.map((segment) => (
          <SegmentStrip
            key={segment.index}
            source={source}
            model={model}
            segment={segment}
            lane={lane}
            axisEndS={axisEndS}
            reduced={reduced}
          />
        ))}
      </ol>
      {lane.bufferedHoles.length > 0 ? (
        <ul className="cx-readout m-0 list-none p-0" data-testid={`conduit-${source}-buffered-holes`}>
          {lane.bufferedHoles.map((hole) => (
            <li key={`${hole.startS}-${hole.endS}`} data-layer="player" data-testid={`conduit-${source}-buffered-hole`}>
              buffered hole <b>{hole.rangeText}</b> · {fmtS(hole.durationS)} s <EvidenceTag layer="player" />
            </li>
          ))}
        </ul>
      ) : null}
      {lane.jumps.length > 0 ? (
        <ul className="cx-readout m-0 list-none p-0" data-testid={`conduit-${source}-jumps`}>
          {lane.jumps.map((jump) => (
            <li key={jump.seq} data-layer="observable" data-testid={`conduit-${source}-jump`}>
              mediaTime jump <b>{fmtS(jump.fromMediaTime)}</b> → <b>{fmtS(jump.toMediaTime)}</b> (
              {jump.deltaS > 0 ? '+' : ''}
              {fmtS(jump.deltaS)} s, no stimulus) <EvidenceTag layer="observable" />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

interface SegmentStripProps {
  readonly source: 'sample' | 'ghost';
  readonly model: ConduitModel;
  readonly segment: ConduitSegment;
  readonly lane: PresentedLane;
  readonly axisEndS: number;
  readonly reduced: boolean;
}

function SegmentStrip({ source, model, segment, lane, axisEndS, reduced }: SegmentStripProps) {
  const id = `conduit-${source}-${segment.index}`;
  const { expected, holeBefore } = segment;
  const marker = model.patch !== null && model.patch.segmentIndex === segment.index ? model.patch : null;
  const presented = lane.perSegment[segment.index] ?? null;
  return (
    <li className="cx-segment" data-testid={id} data-segment={segment.index}>
      <div className="cx-segment-head">
        <span>{segment.label}</span>
        <span>
          {expected.discontinuity ? <span className="cx-emerald">DISCONT </span> : null}
          {expected.gap ? <span className="cx-crimson">GAP </span> : null}
        </span>
      </div>

      <div className="cx-lane" data-testid={`${id}-expected`} data-layer="structural">
        <div className="cx-lane-head">
          <span className="cx-lane-title">{LANE_TITLES.expected}</span>
          <EvidenceTag layer="structural" />
        </div>
        <div className="cx-track">
          <span className="cx-bar" data-layer="structural" style={span(expected.startS, expected.endS, axisEndS)} />
          {marker !== null ? (
            <span
              className="cx-patch-tick"
              data-testid={source === 'ghost' ? 'conduit-patch-marker' : undefined}
              data-status={marker.status}
              data-segment-index={marker.segmentIndex}
              title={`${marker.tag} ${marker.status === 'applied' ? 'inserted' : 'would be inserted'} (${marker.field})`}
              style={{ left: `${pct(expected.startS, axisEndS)}%` }}
            />
          ) : null}
        </div>
        <span className="cx-readout" data-testid={`${id}-expected-readout`}>
          {fmtS(expected.startS)} → <b>{fmtS(expected.endS)}</b>
          {expected.extinfS !== null ? ` · EXTINF ${fmtS(expected.extinfS)}` : ' · EXTINF missing'}
          {marker !== null ? (
            <span className="cx-emerald">
              {' '}
              · {marker.status === 'applied' ? marker.tag : `+ ${marker.tag}`}
            </span>
          ) : null}
        </span>
      </div>

      <div className="cx-lane" data-testid={`${id}-sampled`} data-layer="structural">
        <div className="cx-lane-head">
          <span className="cx-lane-title">{LANE_TITLES.sampled}</span>
          <EvidenceTag layer="structural" />
        </div>
        <div className="cx-track">
          {holeBefore !== null ? (
            <span
              className="cx-hole"
              data-layer="structural"
              data-testid={`${id}-hole`}
              data-bridged-by={holeBefore.bridgedBy ?? 'none'}
              data-pulse={!reduced}
              style={span(holeBefore.startS, holeBefore.endS, axisEndS)}
            />
          ) : null}
          {segment.sampled.map((item) =>
            item.startS !== null && item.endS !== null ? (
              <span
                key={item.trackId}
                className="cx-bar"
                data-layer="structural"
                data-track-id={item.trackId}
                style={span(item.startS, item.endS, axisEndS)}
              />
            ) : null,
          )}
        </div>
        {segment.sampled.map((item) => (
          <span key={item.trackId} className="cx-readout" data-testid={`${id}-sampled-readout-${item.trackId}`}>
            {segment.sampled.length > 1 ? `track ${item.trackId} · ` : ''}
            {item.startS === null ? (
              'segment file absent · no tfdt'
            ) : (
              <>
                tfdt <b>{fmtS(item.startS)}</b> + {fmtS((item.endS ?? item.startS) - item.startS)} →{' '}
                <b>{fmtS(item.endS ?? item.startS)}</b>
              </>
            )}
          </span>
        ))}
        {holeBefore !== null ? (
          <span className="cx-readout cx-crimson" data-testid={`${id}-hole-label`} data-layer="structural">
            {fmtS(holeBefore.durationS)} s hole {fmtRange(holeBefore.startS, holeBefore.endS)}
            {holeBefore.bridgedBy === 'patch' ? (
              <span className="cx-emerald"> · bridged by patch (playlist tag, structural)</span>
            ) : holeBefore.bridgedBy === 'playlist-tag' ? (
              <span className="cx-emerald"> · covered by #EXT-X-DISCONTINUITY (structural)</span>
            ) : null}{' '}
            <EvidenceTag layer="structural" />
          </span>
        ) : null}
      </div>

      <div className="cx-lane" data-testid={`${id}-presented`} data-layer="observable" data-state={lane.status}>
        <div className="cx-lane-head">
          <span className="cx-lane-title">{LANE_TITLES.presented}</span>
          <EvidenceTag layer="observable" />
        </div>
        <div className="cx-track" data-state={presented === null ? 'empty' : 'observed'}>
          {lane.bufferedHoles.map((hole) => (
            <span
              key={`${hole.startS}-${hole.endS}`}
              className="cx-hole"
              data-layer="player"
              data-pulse={!reduced}
              style={span(hole.startS, hole.endS, axisEndS)}
            />
          ))}
          {presented !== null ? (
            <span
              className="cx-bar"
              data-layer="observable"
              style={span(presented.firstMediaTime, presented.lastMediaTime, axisEndS)}
            />
          ) : null}
        </div>
        <span className="cx-readout" data-testid={`${id}-presented-readout`}>
          {presented === null ? (
            '—'
          ) : (
            <>
              {presented.count} frames · <b>{fmtS(presented.firstMediaTime)}</b> → <b>{fmtS(presented.lastMediaTime)}</b>
            </>
          )}
        </span>
      </div>
    </li>
  );
}

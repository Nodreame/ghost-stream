/**
 * Conduit model tests (task 16.4; Requirements 18.4, 21.2; Architecture Invariant 2).
 * Real Core grafter, real bundled sample, real TelemetryCollector. Records in the pure tests are
 * typed literals handed to the model, never produced by the code under test.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeBounds, analyzeF1Hole, applyCandidatePatch, isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import {
  buildConduitModel,
  buildLivePlayerModel,
  buildPresentedLane,
  customerStreamFromVfs,
  detectMediaTimeJumps,
} from '../conduit';
import { TelemetryCollector } from '../telemetry';
import type { TelemetryRecord } from '../telemetry';

const LEFT = 'left';
const RIGHT = 'right';

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

const patchDiff = () => {
  const result = applyCandidatePatch(state.ghostOutput, 'F1');
  if (isTypedError(result)) throw new Error('patch failed');
  return result.diff;
};
const toS = (r: { num: bigint; den: bigint }): number => Number(r.num) / Number(r.den);

let seq = 0;
const base = (playerId: string, t: number) => ({ seq: seq++, t, runtimeVersion: '1.7.4' as const, playerId });
const rvfc = (playerId: string, t: number, mediaTime: number): TelemetryRecord => ({
  ...base(playerId, t),
  layer: 'observable',
  kind: 'rvfc',
  mediaTime,
  presentationTime: t,
});
const buffered = (
  playerId: string,
  t: number,
  ranges: Array<[number, number]>,
  holes: Array<[number, number]>,
): TelemetryRecord => ({ ...base(playerId, t), layer: 'player', kind: 'buffered', ranges, holes, currentTime: null });

describe('structural lanes A and B', () => {
  it('ghost F1: lane A 2,4,6,8; lane B tfdt 0, 3.25, 5.25, 7.25; 1.25 s hole [2.00, 3.25)', () => {
    const model = buildConduitModel(state.ghostOutput, { patchDiff: patchDiff() });
    expect(model.segments.map((s) => s.expected.endS)).toEqual([2, 4, 6, 8]);
    expect(model.segments.map((s) => s.expected.endS)).toEqual(analyzeBounds(state.ghostOutput).playlistBounds.map(toS));
    expect(model.segments.map((s) => s.sampled[0]!.startS)).toEqual([0, 3.25, 5.25, 7.25]);
    expect(model.segments.map((s) => s.sampled[0]!.endS)).toEqual([2, 5.25, 7.25, 9.25]);
    expect(model.holes).toHaveLength(1);
    const hole = model.holes[0]!;
    expect(hole).toMatchObject({ startS: 2, endS: 3.25, durationS: 1.25, segmentIndex: 1, layer: 'structural' });
    expect(hole.rangeText).toBe('[2.00, 3.25)');
    expect(hole.bridgedBy).toBeNull();
    const core = analyzeF1Hole(state.ghostOutput)!;
    expect(core.segmentIndex).toBe(hole.segmentIndex);
    expect(toS(core.duration)).toBe(1.25);
  });

  it('every structural item carries the structural layer', () => {
    const model = buildConduitModel(state.ghostOutput, { patchDiff: patchDiff() });
    for (const segment of model.segments) {
      expect(segment.expected.layer).toBe('structural');
      for (const item of segment.sampled) expect(item.layer).toBe('structural');
      if (segment.holeBefore !== null) expect(segment.holeBefore.layer).toBe('structural');
    }
    expect(model.patch?.layer).toBe('structural');
  });

  it('unpatched model carries the pending patch marker from the real diff', () => {
    const model = buildConduitModel(state.ghostOutput, { patchDiff: patchDiff() });
    expect(model.patch).toMatchObject({
      tag: '#EXT-X-DISCONTINUITY',
      segmentIndex: 1,
      field: 'segments[1].discontinuity',
      before: 'false',
      after: 'true',
      status: 'pending',
    });
    expect(model.patched).toBe(false);
    expect(model.segments[1]!.expected.discontinuity).toBe(false);
  });

  it('patched model: marker applied, hole kept and annotated as bridged by patch (structural)', () => {
    const model = buildConduitModel(state.patchedOutput, { patchDiff: patchDiff() });
    expect(model.patch?.status).toBe('applied');
    expect(model.patched).toBe(true);
    expect(model.segments[1]!.expected.discontinuity).toBe(true);
    // The patch edits the playlist only, so container timing is unchanged.
    expect(model.segments.map((s) => s.sampled[0]!.startS)).toEqual([0, 3.25, 5.25, 7.25]);
    expect(model.holes[0]!.bridgedBy).toBe('patch');
  });

  it('sample model from the real sample VFS: tfdt 0, 292500, ... @90000 and hole [2.00, 3.25)', () => {
    const stream = customerStreamFromVfs(state.sampleVfs, state.playlistUrls.sample);
    if ('kind' in stream) throw new Error(`sample unreadable: ${stream.what}`);
    expect(stream.tracks[0]!.timescale).toBe(90000);
    expect(stream.segments.map((s) => s.tracks[0]!.tfdt)).toEqual([0n, 292500n, 472500n, 652500n]);
    const model = buildConduitModel(stream);
    expect(model.segments.map((s) => s.expected.endS)).toEqual([2, 4, 6, 8]);
    expect(model.segments.map((s) => s.sampled[0]!.startS)).toEqual([0, 3.25, 5.25, 7.25]);
    expect(model.holes.map((h) => h.rangeText)).toEqual(['[2.00, 3.25)']);
    expect(model.patch).toBeNull();
  });

  it('returns a typed error, not a throw, when the sample playlist is absent', () => {
    expect(customerStreamFromVfs(new Map(), 'sample/index.m3u8')).toMatchObject({
      kind: 'sample-structure-error',
      what: 'playlist',
    });
  });
});

describe('lane C from telemetry records only', () => {
  const model = () => buildConduitModel(state.ghostOutput, { patchDiff: patchDiff() });

  it('is empty when there are no records', () => {
    const lane = buildPresentedLane(model(), [], RIGHT);
    expect(lane.status).toBe('empty');
    expect(lane.sampleCount).toBe(0);
    expect(lane.perSegment.every((s) => s === null)).toBe(true);
    expect(lane.bufferedHoles).toEqual([]);
  });

  it('structural records never populate lane C', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    collector.recordStructural({ playerId: RIGHT, runtimeVersion: '1.7.4' }, 'holes', { holes: '[2,3.25)', count: 1 });
    expect(collector.records).toHaveLength(1);
    const lane = buildPresentedLane(model(), collector.records, RIGHT);
    expect(lane.status).toBe('empty');
    expect(lane.sampleCount).toBe(0);
    expect(lane.perSegment.every((s) => s === null)).toBe(true);
    const live = buildLivePlayerModel(collector.records, RIGHT);
    expect(live.window).toEqual([]);
    expect(live.mediaTime).toBeNull();
    expect(live.runtimeVersion).toBeNull();
  });

  it('rVFC records give observable values per segment; buffered holes are tagged player', () => {
    const records: TelemetryRecord[] = [
      rvfc(RIGHT, 100, 0.1),
      rvfc(RIGHT, 200, 1.9),
      rvfc(RIGHT, 300, 3.3),
      rvfc(RIGHT, 400, 5.0),
      buffered(RIGHT, 450, [[0, 2], [3.25, 5.25]], [[2, 3.25]]),
      rvfc(LEFT, 500, 7.0),
    ];
    const lane = buildPresentedLane(model(), records, RIGHT);
    expect(lane.status).toBe('observed');
    expect(lane.sampleCount).toBe(4);
    expect(lane.perSegment[0]).toMatchObject({ layer: 'observable', count: 2, firstMediaTime: 0.1, lastMediaTime: 1.9 });
    expect(lane.perSegment[1]).toMatchObject({ layer: 'observable', count: 2, firstMediaTime: 3.3, lastMediaTime: 5.0 });
    expect(lane.perSegment[2]).toBeNull();
    // The other player's frame is not attributed to this lane.
    expect(lane.perSegment.reduce((n, s) => n + (s?.count ?? 0), 0)).toBe(4);
    expect(lane.bufferedHoles).toHaveLength(1);
    expect(lane.bufferedHoles[0]).toMatchObject({ layer: 'player', startS: 2, endS: 3.25, durationS: 1.25 });
    expect(lane.bufferedHoles[0]!.rangeText).toBe('[2.00, 3.25)');
  });

  it('flags a mediaTime jump with no stimulus, but not one explained by a stimulus', () => {
    const first = rvfc(LEFT, 10, 1.9);
    const second = rvfc(LEFT, 50, 3.3);
    const jumps = detectMediaTimeJumps([first, second], LEFT);
    expect(jumps).toHaveLength(1);
    expect(jumps[0]).toMatchObject({ layer: 'observable', direction: 'forward', fromMediaTime: 1.9, toMediaTime: 3.3 });
    const stimulus: TelemetryRecord = {
      seq: first.seq + 0.5,
      t: 30,
      runtimeVersion: '1.7.4',
      playerId: LEFT,
      layer: 'player',
      kind: 'stimulus',
      action: 'seek',
      requestedBy: 'test',
    };
    expect(detectMediaTimeJumps([first, stimulus, second], LEFT)).toEqual([]);
  });

  it('reports observable unavailable from a layer-status record and invents no value', () => {
    const status: TelemetryRecord = {
      ...base(LEFT, 5),
      layer: 'observable',
      kind: 'layer-status',
      status: 'unavailable',
      reason: 'requestVideoFrameCallback is not available in this browser',
    };
    expect(buildPresentedLane(model(), [status], LEFT).status).toBe('unavailable');
    expect(buildPresentedLane(model(), [status], LEFT).sampleCount).toBe(0);
    expect(buildLivePlayerModel([status], LEFT).mediaTime).toBeNull();
  });

  it('live model windows the trace to the last 30 s of collector time', () => {
    const records = [rvfc(LEFT, 0, 1), rvfc(LEFT, 10_000, 2), rvfc(LEFT, 45_000, 3)];
    const live = buildLivePlayerModel(records, LEFT);
    expect(live.window.map((s) => s.mediaTime)).toEqual([3]);
    expect(live.mediaTime).toBe(3);
    expect(live.runtimeVersion).toBe('1.7.4');
  });
});

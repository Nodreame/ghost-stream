import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type Hls from 'hls.js';
import {
  NOT_OBSERVED_LABEL,
  TelemetryCollector,
  bufferedHoleSignature,
  computeHoles,
  createCrossOriginCounter,
  decideReproduced,
  f1Signature,
  f2Signature,
  fragGapSignature,
  type PerformanceSource,
  type PlayerContext,
  type ResourceEntryLike,
  type RvfcMetadata,
  type TelemetryRecord,
  type TelemetryVideo,
} from '../telemetry';

const LEFT: PlayerContext = { runtimeVersion: '1.7.4', playerId: 'left' };
const RIGHT: PlayerContext = { runtimeVersion: '1.6.13', playerId: 'right' };

/** Fake media element: settable `buffered`, optional rVFC, and a spy on the `currentTime` setter. */
class FakeVideo implements TelemetryVideo {
  ranges: Array<[number, number]> = [];
  readonly currentTimeSetter = vi.fn();
  private time = 0;
  private readonly listeners = new Map<string, Set<() => void>>();
  private frameCallback: ((now: number, metadata: RvfcMetadata) => void) | null = null;
  readonly cancelled: number[] = [];
  requestVideoFrameCallback?: (cb: (now: number, metadata: RvfcMetadata) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;

  constructor(withRvfc = true) {
    if (withRvfc) {
      this.requestVideoFrameCallback = (cb) => {
        this.frameCallback = cb;
        return 7;
      };
      this.cancelVideoFrameCallback = (handle) => {
        this.cancelled.push(handle);
        this.frameCallback = null;
      };
    }
  }
  get buffered() {
    const ranges = this.ranges;
    return { length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] };
  }
  get currentTime(): number {
    return this.time;
  }
  set currentTime(value: number) {
    this.currentTimeSetter(value);
    this.time = value;
  }
  /** Test-side playhead move that does not go through the spied setter. */
  setPlayhead(value: number): void {
    this.time = value;
  }
  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l();
  }
  listenerCount(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
  presentFrame(metadata: RvfcMetadata): void {
    this.frameCallback?.(0, metadata);
  }
}

/** Fake `Hls`: records handlers by event name. */
class FakeHls {
  readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
  on(event: string, handler: (event: string, data: unknown) => void): void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
  }
  off(event: string, handler: (event: string, data: unknown) => void): void {
    this.handlers.get(event)?.delete(handler);
  }
  emit(event: string, data: unknown): void {
    for (const h of [...(this.handlers.get(event) ?? [])]) h(event, data);
  }
  total(): number {
    let n = 0;
    for (const set of this.handlers.values()) n += set.size;
    return n;
  }
}

const EVENTS = {
  MANIFEST_LOADED: 'hlsManifestLoaded',
  LEVEL_LOADED: 'hlsLevelLoaded',
  FRAG_LOADED: 'hlsFragLoaded',
  BUFFER_CREATED: 'hlsBufferCreated',
  BUFFER_APPENDED: 'hlsBufferAppended',
  ERROR: 'hlsError',
};

function newCollector(max?: number) {
  let t = 0;
  const collector = new TelemetryCollector({
    now: () => (t += 10),
    ...(max !== undefined ? { maxRecordsPerPlayer: max } : {}),
  });
  return collector;
}

function layersOf(records: readonly TelemetryRecord[]): string[] {
  return records.map((r) => r.layer);
}

describe('type compatibility with the real runtimes', () => {
  it('accepts a real Hls and HTMLVideoElement (compile-time only)', () => {
    const wire = (hls: Hls, video: HTMLVideoElement): void => {
      const c = new TelemetryCollector();
      c.attachHls(hls, {}, LEFT);
      c.attachMedia(video, LEFT);
    };
    expect(typeof wire).toBe('function');
  });
});

describe('TelemetryCollector records', () => {
  it('tags every record with exactly one valid layer, the runtime version, and a timestamp', () => {
    const c = newCollector();
    const video = new FakeVideo();
    const hls = new FakeHls();
    c.attachMedia(video, LEFT);
    c.attachHls(hls, EVENTS, LEFT);

    video.setPlayhead(1.5);
    video.ranges = [[0, 2]];
    video.fire('waiting');
    video.presentFrame({ mediaTime: 1.5, presentationTime: 100.5, presentedFrames: 3 });
    hls.emit('hlsFragLoaded', { frag: { sn: 1, level: 0 } });
    c.recordLoaderError(LEFT, 'missing URI: seg9.m4s');
    c.recordStimulus(LEFT, 'seek', 'user', 4);
    c.recordAudioOnset(LEFT, 1.0);
    c.recordStructural(LEFT, 'analyzeF1Hole', { holeStart: 2, holeEnd: 3.25 });

    const records = c.records;
    expect(records.length).toBeGreaterThanOrEqual(8);
    const kinds = new Set(records.map((r) => r.kind));
    for (const k of ['rvfc', 'waiting', 'buffered', 'hls-event', 'loader-error', 'stimulus', 'audio-onset', 'structural']) {
      expect(kinds.has(k as TelemetryRecord['kind'])).toBe(true);
    }
    for (const r of records) {
      expect(['structural', 'player', 'observable']).toContain(r.layer);
      expect(Object.keys(r).filter((k) => k === 'layer')).toHaveLength(1);
      expect(r.runtimeVersion).toBe('1.7.4');
      expect(r.playerId).toBe('left');
      expect(typeof r.t).toBe('number');
    }
    // Layer is determined by kind.
    for (const r of records) {
      if (r.kind === 'rvfc' || r.kind === 'audio-onset') expect(r.layer).toBe('observable');
      else if (r.kind === 'structural') expect(r.layer).toBe('structural');
      else if (r.kind !== 'layer-status') expect(r.layer).toBe('player');
    }
    // Injectable clock is used and strictly increasing here.
    const ts = records.map((r) => r.t);
    expect([...ts].sort((a, b) => a - b)).toEqual(ts);
  });

  it('stamps each player with its own runtime version', () => {
    const c = newCollector();
    c.attachMedia(new FakeVideo(), LEFT);
    c.attachMedia(new FakeVideo(), RIGHT);
    expect(new Set(c.recordsFor('left').map((r) => r.runtimeVersion))).toEqual(new Set(['1.7.4']));
    expect(new Set(c.recordsFor('right').map((r) => r.runtimeVersion))).toEqual(new Set(['1.6.13']));
  });

  it('captures rVFC mediaTime and presentationTime and keeps re-arming the callback', () => {
    const c = newCollector();
    const video = new FakeVideo();
    c.attachMedia(video, LEFT);
    expect(c.observableStatus).toBe('available');
    video.presentFrame({ mediaTime: 0.04, presentationTime: 1000, expectedDisplayTime: 1016, presentedFrames: 1 });
    video.presentFrame({ mediaTime: 0.08, presentationTime: 1033 });
    const rvfc = c.records.filter((r) => r.kind === 'rvfc');
    expect(rvfc).toHaveLength(2);
    expect(rvfc[0]).toMatchObject({ mediaTime: 0.04, presentationTime: 1000, expectedDisplayTime: 1016, presentedFrames: 1 });
    expect(rvfc[1]).toMatchObject({ mediaTime: 0.08, presentationTime: 1033 });
  });

  it('marks observable unavailable when rVFC is missing and keeps recording player records', () => {
    const c = newCollector();
    const video = new FakeVideo(false);
    c.attachMedia(video, LEFT);
    expect(c.observableStatus).toBe('unavailable');
    expect(c.observableStatusFor('left')).toBe('unavailable');
    const notes = c.records.filter((r) => r.kind === 'layer-status');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.layer).toBe('observable');

    video.setPlayhead(2);
    video.fire('waiting');
    video.ranges = [[0, 2]];
    video.fire('progress');
    expect(c.records.some((r) => r.kind === 'waiting')).toBe(true);
    expect(c.records.some((r) => r.kind === 'buffered')).toBe(true);
    expect(c.records.some((r) => r.kind === 'rvfc')).toBe(false);
    // The unavailable note is never evidence.
    const sig = { ...f1Signature(), id: 'any', match: () => true, layers: ['player', 'observable'] as const };
    const decision = decideReproduced(c.records.filter((r) => r.kind === 'layer-status'), sig);
    expect(decision.reproduced).toBe(false);
  });

  it('detects holes between consecutive buffered ranges and skips unchanged samples', () => {
    const c = newCollector();
    const video = new FakeVideo();
    c.attachMedia(video, LEFT);
    video.ranges = [[0, 2], [3.25, 5.25]];
    video.fire('progress');
    video.fire('timeupdate'); // unchanged, not re-recorded
    const buffered = c.records.filter((r) => r.kind === 'buffered');
    const last = buffered[buffered.length - 1]!;
    expect(last.kind === 'buffered' && last.holes).toEqual([[2, 3.25]]);
    expect(buffered.filter((r) => r.kind === 'buffered' && r.holes.length > 0)).toHaveLength(1);
    expect(computeHoles([[0, 2], [2.03, 4]])).toEqual([]); // under the 50 ms epsilon
    expect(computeHoles([[0, 2], [2.2, 4]])).toEqual([[2, 2.2]]);
  });

  it('captures fragGap from ERROR details, summarizes payloads, and derives loader errors', () => {
    const c = newCollector();
    const hls = new FakeHls();
    c.attachHls(hls, EVENTS, LEFT);
    hls.emit('hlsError', { type: 'mediaError', details: 'fragGap', fatal: false, frag: { sn: 2, level: 0, start: 2 } });
    hls.emit('hlsError', {
      type: 'networkError',
      details: 'fragLoadError',
      fatal: false,
      response: { code: 404, text: 'missing URI: seg9.m4s' },
      error: new Error('boom'),
      data: new Uint8Array(4),
    });
    const events = c.records.filter((r) => r.kind === 'hls-event');
    expect(events).toHaveLength(2);
    const gap = events[0]!;
    expect(gap.kind === 'hls-event' && gap.summary).toMatchObject({ details: 'fragGap', fatal: false, fragSn: 2, fragStart: 2 });
    const second = events[1]!;
    expect(second.kind === 'hls-event' && 'data' in second.summary).toBe(false);
    const loader = c.records.filter((r) => r.kind === 'loader-error');
    expect(loader).toHaveLength(1);
    expect(loader[0]!.kind === 'loader-error' && loader[0]!.diagnostic).toBe('missing URI: seg9.m4s');
    expect(decideReproduced(c.records, fragGapSignature).reproduced).toBe(true);
  });

  it('records timestampOffset from SourceBuffers in the payload, only when new or changed, read-only', () => {
    const c = newCollector();
    const hls = new FakeHls();
    c.attachHls(hls, EVENTS, LEFT);
    const sb = { timestampOffset: 0 };
    hls.emit('hlsBufferCreated', { tracks: { video: { buffer: sb } } });
    hls.emit('hlsBufferAppended', {});
    sb.timestampOffset = 1.25;
    hls.emit('hlsBufferAppended', {});
    const offsets = c.records.filter((r) => r.kind === 'timestampOffset');
    expect(offsets.map((r) => r.kind === 'timestampOffset' && [r.track, r.value])).toEqual([
      ['video', 0],
      ['video', 1.25],
    ]);
    expect(sb.timestampOffset).toBe(1.25);
  });

  it('never seeks or writes currentTime on any element', () => {
    const c = newCollector();
    const left = new FakeVideo();
    const right = new FakeVideo();
    const hls = new FakeHls();
    c.attachMedia(left, LEFT);
    c.attachMedia(right, RIGHT);
    c.attachHls(hls, EVENTS, LEFT);
    left.ranges = [[0, 2], [3.25, 5]];
    right.ranges = [[0, 5]];
    for (const type of ['waiting', 'progress', 'timeupdate', 'seeking', 'seeked', 'canplay', 'stalled']) {
      left.fire(type);
      right.fire(type);
    }
    left.presentFrame({ mediaTime: 1, presentationTime: 1 });
    right.presentFrame({ mediaTime: 1, presentationTime: 1 });
    hls.emit('hlsError', { details: 'fragGap' });
    hls.emit('hlsBufferAppended', {});
    c.recordStimulus(LEFT, 'seek', 'user', 3);
    expect(left.currentTimeSetter).not.toHaveBeenCalled();
    expect(right.currentTimeSetter).not.toHaveBeenCalled();
    // Players stay independent: left events create no right records.
    expect(c.recordsFor('right').every((r) => r.playerId === 'right')).toBe(true);
  });

  it('clear() empties records (per player or all) and notifies subscribers', () => {
    const c = newCollector();
    const events: string[] = [];
    c.subscribe((e) => events.push(e.type));
    const v1 = new FakeVideo();
    c.attachMedia(v1, LEFT);
    c.attachMedia(new FakeVideo(), RIGHT);
    v1.presentFrame({ mediaTime: 1, presentationTime: 1 });
    expect(c.recordsFor('left').length).toBeGreaterThan(0);
    c.clear('left');
    expect(c.recordsFor('left')).toHaveLength(0);
    c.recordAudioOnset(RIGHT, 1);
    expect(c.recordsFor('right').length).toBeGreaterThan(0);
    c.clear();
    expect(c.records).toHaveLength(0);
    expect(events).toContain('cleared');
    expect(events).toContain('record');
    // A fresh buffered sample is taken after clear (dedupe state was reset).
    v1.ranges = [[0, 1]];
    v1.fire('progress');
    expect(c.recordsFor('left').some((r) => r.kind === 'buffered')).toBe(true);
  });

  it('detach() removes all handlers and stops the rVFC loop', () => {
    const c = newCollector();
    const video = new FakeVideo();
    const hls = new FakeHls();
    c.attachMedia(video, LEFT);
    c.attachHls(hls, EVENTS, LEFT);
    expect(video.listenerCount()).toBeGreaterThan(0);
    expect(hls.total()).toBeGreaterThan(0);
    c.detach();
    expect(video.listenerCount()).toBe(0);
    expect(hls.total()).toBe(0);
    expect(video.cancelled).toEqual([7]);
    const before = c.records.length;
    video.fire('waiting');
    hls.emit('hlsError', { details: 'fragGap' });
    expect(c.records).toHaveLength(before);
  });

  it('bounds memory with a per-player ring cap', () => {
    const c = newCollector(5);
    for (let i = 0; i < 12; i++) c.recordAudioOnset(LEFT, i);
    c.recordAudioOnset(RIGHT, 99);
    expect(c.recordsFor('left')).toHaveLength(5);
    expect(c.recordsFor('right')).toHaveLength(1);
    const kept = c.recordsFor('left').map((r) => r.kind === 'audio-onset' && r.mediaTime);
    expect(kept).toEqual([7, 8, 9, 10, 11]);
    expect(c.droppedCount).toBe(7);
  });

  it('refuses to reuse a player id with a different runtime without detaching first', () => {
    const c = newCollector();
    c.attachMedia(new FakeVideo(), LEFT);
    expect(() => c.attachMedia(new FakeVideo(), { runtimeVersion: '1.6.13', playerId: 'left' })).toThrow();
    c.detach('left');
    c.clear('left');
    c.attachMedia(new FakeVideo(), { runtimeVersion: '1.6.13', playerId: 'left' });
    expect(c.recordsFor('left').every((r) => r.runtimeVersion === '1.6.13')).toBe(true);
  });
});

describe('decideReproduced', () => {
  it('never reproduces from a structural record', () => {
    const c = newCollector();
    c.recordStructural(LEFT, 'analyzeF1Hole', { holeStart: 2, holeEnd: 3.25 });
    const permissive = { id: 'x', description: 'x', layers: ['player', 'observable'] as const, match: () => true };
    for (const sig of [f1Signature(), f2Signature, bufferedHoleSignature(2, 3.25), permissive]) {
      const d = decideReproduced(c.records, sig);
      expect(d).toEqual({ reproduced: false, label: NOT_OBSERVED_LABEL });
    }
    expect(NOT_OBSERVED_LABEL).toBe('structurally present, not observed');
  });

  it('reproduces F1 from a player buffered hole and returns the evidence', () => {
    const c = newCollector();
    const video = new FakeVideo();
    c.attachMedia(video, LEFT);
    c.recordStructural(LEFT, 'analyzeF1Hole', { holeStart: 2, holeEnd: 3.25 });
    video.ranges = [[0, 2], [3.25, 5.25]];
    video.fire('progress');
    const d = decideReproduced(c.records, f1Signature());
    expect(d.reproduced).toBe(true);
    if (d.reproduced) {
      expect(d.evidence.length).toBeGreaterThan(0);
      expect(layersOf(d.evidence).every((l) => l === 'player' || l === 'observable')).toBe(true);
    }
  });

  it('reproduces F1 from an observable mediaTime jump, but not when the harness seeked in between', () => {
    const c = newCollector();
    const video = new FakeVideo();
    c.attachMedia(video, LEFT);
    video.presentFrame({ mediaTime: 1.96, presentationTime: 1 });
    video.presentFrame({ mediaTime: 3.25, presentationTime: 2 });
    const hit = decideReproduced(c.records, f1Signature());
    expect(hit.reproduced).toBe(true);

    const c2 = newCollector();
    const v2 = new FakeVideo();
    c2.attachMedia(v2, LEFT);
    v2.presentFrame({ mediaTime: 1.96, presentationTime: 1 });
    c2.recordStimulus(LEFT, 'seek', 'user', 3.3);
    v2.presentFrame({ mediaTime: 3.3, presentationTime: 2 });
    expect(decideReproduced(c2.records, f1Signature()).reproduced).toBe(false);
  });

  it('returns the label when only unrelated player records exist', () => {
    const c = newCollector();
    const video = new FakeVideo();
    c.attachMedia(video, LEFT);
    video.ranges = [[0, 2]];
    video.fire('progress');
    video.setPlayhead(0);
    video.fire('waiting'); // startup wait, far from 2.00
    video.presentFrame({ mediaTime: 0.04, presentationTime: 1 });
    video.presentFrame({ mediaTime: 0.08, presentationTime: 2 });
    expect(decideReproduced(c.records, f1Signature())).toEqual({
      reproduced: false,
      label: 'structurally present, not observed',
    });
  });

  it('scopes the decision by runtime version', () => {
    const c = newCollector();
    const left = new FakeVideo();
    const right = new FakeVideo();
    c.attachMedia(left, LEFT);
    c.attachMedia(right, RIGHT);
    left.ranges = [[0, 2], [3.25, 5]];
    left.fire('progress');
    expect(decideReproduced(c.records, f1Signature(), { runtimeVersion: '1.7.4' }).reproduced).toBe(true);
    expect(decideReproduced(c.records, f1Signature(), { runtimeVersion: '1.6.13' }).reproduced).toBe(false);
  });

  it('reproduces F2 from a fragGap event and from a missing-URI loader error', () => {
    const c = newCollector();
    expect(decideReproduced(c.records, f2Signature).reproduced).toBe(false);
    c.recordLoaderError(LEFT, 'missing URI: seg2.m4s');
    expect(decideReproduced(c.records, f2Signature).reproduced).toBe(true);
    const c2 = newCollector();
    const hls = new FakeHls();
    c2.attachHls(hls, EVENTS, LEFT);
    hls.emit('hlsError', { details: 'fragGap' });
    expect(decideReproduced(c2.records, f2Signature).reproduced).toBe(true);
  });
});

describe('cross-origin request counter', () => {
  function source(entries: ResourceEntryLike[]): PerformanceSource & { push(e: ResourceEntryLike): void } {
    let handler: ((e: readonly ResourceEntryLike[]) => void) | null = null;
    return {
      getEntries: () => entries,
      observe(cb) {
        handler = cb;
        return () => {
          handler = null;
        };
      },
      push(e) {
        entries.push(e);
        handler?.([e]);
      },
    };
  }
  const ORIGIN = 'http://localhost:5180';

  it('reads zero for same-origin, relative, blob, and data resources', () => {
    const counter = createCrossOriginCounter(
      ORIGIN,
      source([
        { name: `${ORIGIN}/assets/hls.min.js`, startTime: 1 },
        { name: `${ORIGIN}/assets/donor-video-2s/seg0.m4s`, startTime: 2 },
        { name: 'blob:http://localhost:5180/7c9e-uuid', startTime: 3 },
        { name: 'data:video/mp4;base64,AAAA', startTime: 4 },
      ]),
    );
    expect(counter.count).toBe(0);
    expect(counter.entries).toEqual([]);
  });

  it('counts one injected cross-origin entry and notifies subscribers', () => {
    const src = source([{ name: `${ORIGIN}/index.js`, startTime: 1 }]);
    const counter = createCrossOriginCounter(ORIGIN, src);
    const seen: number[] = [];
    counter.subscribe((s) => seen.push(s.count));
    src.push({ name: 'https://cdn.example.com/video/seg1.ts', startTime: 5 });
    expect(counter.count).toBe(1);
    expect(counter.entries).toEqual(['https://cdn.example.com/video/seg1.ts']);
    expect(seen).toEqual([1]);
    // The same entry observed again (initial read overlap) is not double counted.
    counter.refresh();
    expect(counter.count).toBe(1);
  });

  it('treats a different port or scheme as cross-origin and defaults to location.origin', () => {
    const counter = createCrossOriginCounter(
      ORIGIN,
      source([
        { name: 'http://localhost:9999/x', startTime: 1 },
        { name: 'https://localhost:5180/x', startTime: 2 },
      ]),
    );
    expect(counter.count).toBe(2);
    const dflt = createCrossOriginCounter(undefined, source([{ name: `${location.origin}/a.js`, startTime: 1 }]));
    expect(dflt.count).toBe(0);
  });

  it('reads zero from the real browser performance source in the test environment', () => {
    const counter = createCrossOriginCounter();
    expect(counter.count).toBe(0);
    counter.dispose();
  });
});

describe('telemetry isolation from Core', () => {
  it('the telemetry sources import nothing from Core, Grafter, recipe, or the comparator', () => {
    const dir = join(__dirname, '..', 'telemetry');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(dir, file), 'utf8');
      const imports = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const spec of imports) {
        expect(spec.startsWith('./'), `${file} imports ${spec}`).toBe(true);
      }
    }
  });
});

import { HOLE_EPSILON_S, computeHoles, readRanges, type TimeRangesLike } from './holes';
import { summarizePayload } from './summarize';
import type {
  ObservableStatus,
  PayloadSummary,
  PlayerContext,
  TelemetryEvent,
  TelemetryListener,
  TelemetryRecord,
} from './types';

/**
 * Telemetry_Collector (Requirements 21.1-21.3, 21.6, 20.5, 20.6).
 *
 * Passive only. The collector reads from media elements and `hls.js`, and it NEVER seeks, sets
 * `currentTime`, or writes `SourceBuffer.timestampOffset`. The structural types below expose only
 * read access to the media element, so a write does not compile.
 *
 * Isolation (Requirement 20.4): every handler closes over its own player's state. No handler reads
 * another player's records or touches another player's element.
 *
 * Layer assignment is fixed by record kind (see `types.ts`). `structural` records come only from
 * `recordStructural`, which is the conduit for Core's pure analyses.
 */

export interface RvfcMetadata {
  readonly mediaTime: number;
  readonly presentationTime: number;
  readonly expectedDisplayTime?: number;
  readonly presentedFrames?: number;
}

/** Read-only view of a media element. `HTMLVideoElement` satisfies it. */
export interface TelemetryVideo {
  readonly buffered: TimeRangesLike;
  readonly currentTime?: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  requestVideoFrameCallback?(callback: (now: number, metadata: RvfcMetadata) => void): number;
  cancelVideoFrameCallback?(handle: number): void;
}

/** The subset of `Hls` the collector uses. `Hls` satisfies it. */
export interface HlsLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: any, listener: any): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(event: any, listener: any): void;
}

export interface TelemetryCollectorOptions {
  /** Millisecond clock. Defaults to `performance.now()`. Inject a fake in tests. */
  readonly now?: () => number;
  /** Ring cap per player. Oldest records are dropped first. Default 5000. */
  readonly maxRecordsPerPlayer?: number;
  /** Gap above which two buffered ranges count as a hole, seconds. Default `HOLE_EPSILON_S`. */
  readonly holeEpsilon?: number;
}

export const DEFAULT_MAX_RECORDS_PER_PLAYER = 5000;

/** `hls.js` event keys the collector subscribes to, when the runtime's `Events` object has them. */
export const HLS_EVENT_KEYS = [
  'MANIFEST_LOADED',
  'LEVEL_LOADED',
  'LEVEL_SWITCHED',
  'FRAG_LOADED',
  'FRAG_CHANGED',
  'FRAG_PARSING_INIT_SEGMENT',
  'INIT_PTS_FOUND',
  'BUFFER_CREATED',
  'BUFFER_APPENDING',
  'BUFFER_APPENDED',
  'BUFFER_EOS',
  'ERROR',
  // In `hls.js` 1.6/1.7 `fragGap` is an ERROR detail, not an event, so `Events.FRAG_GAP` is
  // normally absent. It is looked up anyway so a runtime that does export it is captured.
  'FRAG_GAP',
] as const;

/** Media events recorded as `media-event`. */
const MEDIA_EVENTS = ['canplay', 'playing', 'pause', 'seeking', 'seeked', 'ended', 'stalled', 'error'] as const;
/** Media events after which `buffered` is re-sampled. */
const SAMPLE_EVENTS = ['progress', 'timeupdate', 'loadedmetadata', 'durationchange', 'seeking', 'seeked', 'canplay', 'playing'] as const;

type NewRecord =
  TelemetryRecord extends infer R
    ? R extends TelemetryRecord
      ? Omit<R, 'seq' | 't' | 'runtimeVersion' | 'playerId'>
      : never
    : never;

interface SourceBufferLike {
  readonly timestampOffset?: number;
}

interface PlayerState {
  readonly ctx: PlayerContext;
  video: TelemetryVideo | null;
  observable: ObservableStatus;
  rvfcHandle: number | null;
  lastRangesKey: string | null;
  readonly lastOffsets: Map<string, number>;
  readonly sourceBuffers: Map<string, SourceBufferLike>;
  readonly cleanups: Array<() => void>;
  hlsCleanup: (() => void) | null;
}

export class TelemetryCollector {
  private readonly now: () => number;
  private readonly cap: number;
  private readonly holeEpsilon: number;
  private readonly store = new Map<string, TelemetryRecord[]>();
  private readonly players = new Map<string, PlayerState>();
  private readonly listeners = new Set<TelemetryListener>();
  private seq = 0;
  private dropped = 0;
  private cache: readonly TelemetryRecord[] | null = null;

  constructor(options: TelemetryCollectorOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.cap = Math.max(1, Math.floor(options.maxRecordsPerPlayer ?? DEFAULT_MAX_RECORDS_PER_PLAYER));
    this.holeEpsilon = options.holeEpsilon ?? HOLE_EPSILON_S;
  }

  /** All records across players, ordered by sequence. The array is a snapshot; do not mutate it. */
  get records(): readonly TelemetryRecord[] {
    if (this.cache === null) {
      const all: TelemetryRecord[] = [];
      for (const list of this.store.values()) all.push(...list);
      all.sort((a, b) => a.seq - b.seq);
      this.cache = all;
    }
    return this.cache;
  }

  recordsFor(playerId: string): readonly TelemetryRecord[] {
    return this.store.get(playerId) ?? [];
  }

  /** Number of records evicted by the ring cap since the last `clear()`. */
  get droppedCount(): number {
    return this.dropped;
  }

  /**
   * Aggregate observable-layer status: `idle` with nothing attached, `unavailable` if any attached
   * player lacks `requestVideoFrameCallback`, otherwise `available`.
   */
  get observableStatus(): ObservableStatus {
    let status: ObservableStatus = 'idle';
    for (const state of this.players.values()) {
      if (state.observable === 'unavailable') return 'unavailable';
      if (state.observable === 'available') status = 'available';
    }
    return status;
  }

  observableStatusFor(playerId: string): ObservableStatus {
    return this.players.get(playerId)?.observable ?? 'idle';
  }

  subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Hooks a media element: `requestVideoFrameCallback`, `waiting`, other media events, and
   * `buffered` sampling. Re-attaching the same `playerId` replaces the previous attachment.
   * Returns a function that detaches this element.
   */
  attachMedia(video: TelemetryVideo, ctx: PlayerContext): () => void {
    this.detachMediaOf(ctx.playerId);
    const state = this.stateFor(ctx);
    state.video = video;

    const listen = (type: string, handler: () => void): void => {
      video.addEventListener(type, handler);
      state.cleanups.push(() => video.removeEventListener(type, handler));
    };

    listen('waiting', () => {
      this.add(state.ctx, { layer: 'player', kind: 'waiting', currentTime: readTime(video) });
      this.sampleBuffered(state);
    });
    for (const name of MEDIA_EVENTS) {
      listen(name, () => {
        this.add(state.ctx, { layer: 'player', kind: 'media-event', name, currentTime: readTime(video) });
      });
    }
    for (const name of SAMPLE_EVENTS) {
      listen(name, () => this.sampleBuffered(state));
    }

    if (typeof video.requestVideoFrameCallback === 'function') {
      this.setObservable(state, 'available');
      const onFrame = (_now: number, metadata: RvfcMetadata): void => {
        this.add(state.ctx, {
          layer: 'observable',
          kind: 'rvfc',
          mediaTime: metadata.mediaTime,
          presentationTime: metadata.presentationTime,
          ...(metadata.expectedDisplayTime !== undefined
            ? { expectedDisplayTime: metadata.expectedDisplayTime }
            : {}),
          ...(metadata.presentedFrames !== undefined ? { presentedFrames: metadata.presentedFrames } : {}),
        });
        if (state.video === video) state.rvfcHandle = video.requestVideoFrameCallback!(onFrame);
      };
      state.rvfcHandle = video.requestVideoFrameCallback(onFrame);
      state.cleanups.push(() => {
        if (state.rvfcHandle !== null && typeof video.cancelVideoFrameCallback === 'function') {
          video.cancelVideoFrameCallback(state.rvfcHandle);
        }
        state.rvfcHandle = null;
      });
    } else {
      this.markObservableUnavailable(state);
    }

    this.sampleBuffered(state);
    return () => {
      if (state.video === video) this.detachMediaOf(ctx.playerId);
    };
  }

  /**
   * Registers handlers for the events in `HLS_EVENT_KEYS` that exist on `events` (`Hls.Events`).
   * The collector reads `timestampOffset` only from SourceBuffers that `hls.js` exposes in event
   * payloads (`BUFFER_CREATED` `tracks[*].buffer`), because the controller's own SourceBuffers are
   * internal. Offsets are therefore sampled on `BUFFER_CREATED`, `BUFFER_APPENDING`, and
   * `BUFFER_APPENDED`, and a record is written when the value is first seen or changes.
   * Returns a function that unregisters the handlers.
   */
  attachHls(hls: HlsLike, events: Readonly<Record<string, unknown>>, ctx: PlayerContext): () => void {
    this.detachHlsOf(ctx.playerId);
    const state = this.stateFor(ctx);
    const registered: Array<[string, (event: string, data: unknown) => void]> = [];

    for (const key of HLS_EVENT_KEYS) {
      const name = events[key];
      if (typeof name !== 'string') continue;
      const handler = (_event: string, data: unknown): void => this.onHlsEvent(state, name, data);
      hls.on(name, handler);
      registered.push([name, handler]);
    }
    const cleanup = (): void => {
      for (const [name, handler] of registered) hls.off(name, handler);
      registered.length = 0;
    };
    state.hlsCleanup = cleanup;
    return () => {
      if (state.hlsCleanup === cleanup) this.detachHlsOf(ctx.playerId);
    };
  }

  /** Detaches one player's hooks, or every player's when `playerId` is omitted. Records are kept. */
  detach(playerId?: string): void {
    const ids = playerId === undefined ? [...this.players.keys()] : [playerId];
    for (const id of ids) {
      this.detachMediaOf(id);
      this.detachHlsOf(id);
      this.players.delete(id);
    }
  }

  /**
   * Empties the stored records (one player, or all). Used on a runtime switch (Requirement 20.5).
   * Attachments stay in place. An `unavailable` observable layer is re-noted so the ledger stays
   * honest after a clear.
   */
  clear(playerId?: string): void {
    if (playerId === undefined) {
      this.store.clear();
      this.dropped = 0;
    } else {
      this.store.delete(playerId);
    }
    this.cache = null;
    for (const [id, state] of this.players) {
      if (playerId !== undefined && id !== playerId) continue;
      state.lastRangesKey = null;
      state.lastOffsets.clear();
    }
    this.emit({ type: 'cleared', ...(playerId !== undefined ? { playerId } : {}) });
    for (const [id, state] of this.players) {
      if (playerId !== undefined && id !== playerId) continue;
      if (state.observable === 'unavailable') this.noteUnavailable(state);
    }
  }

  /** Conduit for Core's pure analyses (for example the F1 hole). The player never calls this. */
  recordStructural(ctx: PlayerContext, analysis: string, summary: PayloadSummary): TelemetryRecord {
    return this.add(ctx, { layer: 'structural', kind: 'structural', analysis, summary });
  }

  /** A local loader failure not already surfaced through an `hls.js` ERROR event. */
  recordLoaderError(ctx: PlayerContext, diagnostic: string): TelemetryRecord {
    return this.add(ctx, { layer: 'player', kind: 'loader-error', diagnostic });
  }

  /** A stimulus the harness applied. Context only, never evidence. */
  recordStimulus(
    ctx: PlayerContext,
    action: string,
    requestedBy: string,
    targetTime?: number,
  ): TelemetryRecord {
    return this.add(ctx, {
      layer: 'player',
      kind: 'stimulus',
      action,
      requestedBy,
      ...(targetTime !== undefined ? { targetTime } : {}),
    });
  }

  /** An audio beat onset detected at `mediaTime` (F3). Observable layer. */
  recordAudioOnset(ctx: PlayerContext, mediaTime: number, level?: number): TelemetryRecord {
    return this.add(ctx, {
      layer: 'observable',
      kind: 'audio-onset',
      mediaTime,
      ...(level !== undefined ? { level } : {}),
    });
  }

  /** Reads one SourceBuffer's `timestampOffset` and records it when new or changed. Read-only. */
  recordTimestampOffset(ctx: PlayerContext, track: string, buffer: SourceBufferLike): void {
    const state = this.stateFor(ctx);
    this.sampleOffset(state, track, buffer);
  }

  // ---------------------------------------------------------------------------------------------

  private stateFor(ctx: PlayerContext): PlayerState {
    const existing = this.players.get(ctx.playerId);
    if (existing) {
      if (existing.ctx.runtimeVersion !== ctx.runtimeVersion) {
        throw new Error(
          `player "${ctx.playerId}" is attached for runtime ${existing.ctx.runtimeVersion}; ` +
            `detach and clear it before using ${ctx.runtimeVersion}`,
        );
      }
      return existing;
    }
    const state: PlayerState = {
      ctx: { runtimeVersion: ctx.runtimeVersion, playerId: ctx.playerId },
      video: null,
      observable: 'idle',
      rvfcHandle: null,
      lastRangesKey: null,
      lastOffsets: new Map(),
      sourceBuffers: new Map(),
      cleanups: [],
      hlsCleanup: null,
    };
    this.players.set(ctx.playerId, state);
    return state;
  }

  private detachMediaOf(playerId: string): void {
    const state = this.players.get(playerId);
    if (!state) return;
    for (const fn of state.cleanups.splice(0)) fn();
    state.video = null;
    state.observable = 'idle';
  }

  private detachHlsOf(playerId: string): void {
    const state = this.players.get(playerId);
    if (!state?.hlsCleanup) return;
    state.hlsCleanup();
    state.hlsCleanup = null;
    state.sourceBuffers.clear();
  }

  private setObservable(state: PlayerState, status: ObservableStatus): void {
    if (state.observable === status) return;
    state.observable = status;
    this.emit({ type: 'status', playerId: state.ctx.playerId, status });
  }

  private markObservableUnavailable(state: PlayerState): void {
    this.setObservable(state, 'unavailable');
    this.noteUnavailable(state);
  }

  private noteUnavailable(state: PlayerState): void {
    this.add(state.ctx, {
      layer: 'observable',
      kind: 'layer-status',
      status: 'unavailable',
      reason: 'requestVideoFrameCallback is not available in this browser',
    });
  }

  private sampleBuffered(state: PlayerState): void {
    const video = state.video;
    if (!video) return;
    const ranges = readRanges(video.buffered);
    // Skip unchanged samples so `timeupdate` (about 4 Hz) does not flood the ring buffer.
    const key = ranges.map(([s, e]) => `${s}:${e}`).join('|');
    if (key === state.lastRangesKey) return;
    state.lastRangesKey = key;
    this.add(state.ctx, {
      layer: 'player',
      kind: 'buffered',
      ranges,
      holes: computeHoles(ranges, this.holeEpsilon),
      currentTime: readTime(video),
    });
  }

  private sampleOffset(state: PlayerState, track: string, buffer: SourceBufferLike): void {
    let value: unknown;
    try {
      value = buffer.timestampOffset;
    } catch {
      return;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    if (state.lastOffsets.get(track) === value) return;
    state.lastOffsets.set(track, value);
    this.add(state.ctx, { layer: 'player', kind: 'timestampOffset', track, value });
  }

  private sampleAllOffsets(state: PlayerState): void {
    for (const [track, buffer] of state.sourceBuffers) this.sampleOffset(state, track, buffer);
  }

  private onHlsEvent(state: PlayerState, name: string, data: unknown): void {
    const summary = summarizePayload(data);
    this.add(state.ctx, { layer: 'player', kind: 'hls-event', name, summary });

    if (name === 'hlsBufferCreated') this.collectSourceBuffers(state, data);
    if (name === 'hlsBufferCreated' || name === 'hlsBufferAppending' || name === 'hlsBufferAppended') {
      this.sampleAllOffsets(state);
    }
    if (name === 'hlsBufferAppended') this.sampleBuffered(state);

    if (name === 'hlsError') {
      const details = summary['details'];
      if (typeof details === 'string' && /(LoadError|LoadTimeOut)$/.test(details)) {
        const diagnostic = summary['responseText'] ?? summary['errorMessage'] ?? summary['reason'] ?? details;
        this.add(state.ctx, { layer: 'player', kind: 'loader-error', diagnostic: String(diagnostic) });
      }
    }
  }

  private collectSourceBuffers(state: PlayerState, data: unknown): void {
    const tracks = (data as { tracks?: unknown } | null)?.tracks;
    if (typeof tracks !== 'object' || tracks === null) return;
    for (const [track, entry] of Object.entries(tracks)) {
      const buffer = (entry as { buffer?: unknown } | null)?.buffer;
      if (typeof buffer === 'object' && buffer !== null) state.sourceBuffers.set(track, buffer as SourceBufferLike);
    }
  }

  private add(ctx: PlayerContext, partial: NewRecord): TelemetryRecord {
    const record = {
      ...partial,
      seq: this.seq++,
      t: this.now(),
      runtimeVersion: ctx.runtimeVersion,
      playerId: ctx.playerId,
    } as TelemetryRecord;
    let list = this.store.get(ctx.playerId);
    if (!list) {
      list = [];
      this.store.set(ctx.playerId, list);
    }
    list.push(record);
    if (list.length > this.cap) {
      const excess = list.length - this.cap;
      list.splice(0, excess);
      this.dropped += excess;
    }
    this.cache = null;
    this.emit({ type: 'record', record });
    return record;
  }

  private emit(event: TelemetryEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A faulty UI listener must not break collection.
      }
    }
  }
}

function readTime(video: TelemetryVideo): number | null {
  const value = video.currentTime;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

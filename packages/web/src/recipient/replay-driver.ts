/**
 * Recipient replay driver (task 17.2; Requirements 22.3, 20.3, 20.4, 20.5, 21.2, 21.5, 21.6;
 * Architecture Invariants 2 and 4).
 *
 * On "Start blind replay" it plays the broken stream and the patched stream in two independent
 * sessions: each has its own `Hls`, its own `<video>` element, and its own Virtual_Loader over its
 * own virtual file map. The collector records `mediaTime`, `buffered` holes, and `hls.js` events per
 * Evidence_Layer under the player ids `recipient-broken` and `recipient-patched`.
 *
 * Blind replay and honest telemetry:
 *  - Nothing here moves a playhead. No `requestSeek`, no `currentTime` write, and each side starts
 *    with `session.start()` only.
 *  - Every handler closes over ONE side's session and element. No handler reads the other side, and
 *    no handler reads the collector. The only shared object is the `reportFinished` callback, which
 *    reports "this side is done" to the machine.
 *  - This module never sees the Sender_Expectation or the Comparator. The sealed holder is out of
 *    reach (it is a local of the machine), and the Comparator runs only after `revealing`.
 *
 * Finishing: a side finishes when its element reports `ended`, `hls.js` raises a fatal ERROR, the
 * runtime or the session cannot start, or the timeout guard fires. A side with no stream was already
 * `skipped` by the machine, so one finished side suffices for an F2 missing-segment recipe.
 *
 * Network (Invariant 4): the sessions read only their own virtual file maps. No `fetch`, no XHR.
 */
import { loadRuntime as loadPinnedRuntime } from '../player/runtimes';
import { createPlayerSession } from '../player/session';
import type { PinnedRuntime, PlayerSession } from '../player';
import type { CreateSession, LoadRuntime } from '../engine/types';
import { MSE_UNSUPPORTED_REPLAY_MESSAGE, createReplayReport } from './replay-report';
import type { ReplayReportHolder, SideReason } from './replay-report';
import type { ReplayContext, ReplayDriver, ReplaySide, ReplayStream } from './types';
export const DEFAULT_REPLAY_TIMEOUT_MS = 60_000;
export interface ReplayDriverOptions {
  /** Injectable for tests. Defaults to the lazy pinned `loadRuntime`. */
  readonly loadRuntime?: LoadRuntime;
  /** Injectable for tests. Defaults to `createPlayerSession`. */
  readonly createSession?: CreateSession;
  /** Stops waiting for a side to end after this long. Default 60 s. */
  readonly timeoutMs?: number;
  /** Where the driver notes how each side ended. The reveal handler reads it afterwards. */
  readonly report?: ReplayReportHolder;
}
/** One live side: its session plus what is needed to detach it cleanly. */
interface LiveSide {
  readonly side: ReplaySide;
  readonly session: PlayerSession;
  readonly home: { readonly parent: Node | null; readonly next: Node | null };
  /** Removes this side's own listeners. */
  readonly removeListeners: () => void;
}
const SIDES: readonly ReplaySide[] = ['broken', 'patched'];
export function createReplayDriver(options: ReplayDriverOptions = {}): ReplayDriver {
  const loadRuntime = options.loadRuntime ?? loadPinnedRuntime;
  const createSession = options.createSession ?? createPlayerSession;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
  const report = options.report ?? createReplayReport();
  return (context: ReplayContext) => {
    const { streams, collector } = context;
    const playable: ReadonlyArray<readonly [ReplaySide, ReplayStream]> = [
      ['broken', streams.broken],
      ...(streams.patched === null ? [] : ([['patched', streams.patched]] as const)),
    ];
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const live = new Map<ReplaySide, LiveSide>();
    const finished = new Set<ReplaySide>();
    const version = context.runtime();
    report.begin(version, timeoutMs);
    if (streams.patched === null) {
      report.setSide('patched', {
        outcome: 'skipped',
        reason: 'skipped',
        detail: streams.patchNote ?? 'no Candidate_Patch applies',
      });
    }
    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    /** Reports one side done, once. The report is written first, so the reveal can read it. */
    const finish = (side: ReplaySide, outcome: 'ended' | 'failed', reason: SideReason, detail: string | null): void => {
      if (cancelled || finished.has(side)) return;
      finished.add(side);
      report.setSide(side, { outcome, reason, detail });
      if (playable.every(([s]) => finished.has(s))) clearTimer();
      context.reportFinished(side, outcome);
    };
    const destroySide = (current: LiveSide): void => {
      live.delete(current.side);
      current.removeListeners();
      const { video } = current.session;
      try {
        current.session.destroy();
      } catch {
        // Teardown must always finish.
      }
      // A destroyed session removes its element. Put it back where React rendered it.
      const { parent, next } = current.home;
      if (!video.isConnected && parent !== null && parent.isConnected) {
        parent.insertBefore(video, next !== null && next.parentNode === parent ? next : null);
      }
    };
    const destroyAll = (): void => {
      for (const current of [...live.values()]) destroySide(current);
    };
    const failAll = (reason: SideReason, detail: string | null): void => {
      for (const [side] of playable) finish(side, 'failed', reason, detail);
    };
    /** Creates one side. Every closure below captures only this side's session and element. */
    const open = (pinned: PinnedRuntime, side: ReplaySide, stream: ReplayStream): boolean => {
      const video = context.videos()[side];
      if (video === null) {
        finish(side, 'failed', 'session-failed', 'video-slot-missing');
        return false;
      }
      const created = createSession({
        runtime: pinned,
        vfs: stream.vfs,
        playlistUrl: stream.playlistUrl,
        playerId: stream.playerId,
        collector,
        videoElement: video,
        controls: true,
      });
      if (!created.ok) {
        finish(side, 'failed', 'session-failed', created.error.kind);
        return false;
      }
      const session = created.value;
      const onEnded = (): void => finish(side, 'ended', 'ended', null);
      const onError = (_event: unknown, data: unknown): void => {
        const record = data as { fatal?: boolean; details?: unknown } | null;
        if (record?.fatal !== true) return;
        finish(side, 'failed', 'fatal-error', typeof record.details === 'string' ? record.details : 'unknown');
      };
      video.addEventListener('ended', onEnded);
      session.hls.on(pinned.Events.ERROR, onError);
      live.set(side, {
        side,
        session,
        home: { parent: video.parentNode, next: video.nextSibling },
        removeListeners: () => {
          video.removeEventListener('ended', onEnded);
          try {
            session.hls.off(pinned.Events.ERROR, onError);
          } catch {
            // The session may already have destroyed its `Hls`.
          }
        },
      });
      return true;
    };
    const onTimeout = (): void => {
      timer = null;
      for (const [side] of playable) {
        if (finished.has(side)) continue;
        const current = live.get(side);
        if (current !== undefined) {
          // Stop loading so no later record changes what the comparison reads. This is not a seek.
          try {
            current.session.hls.stopLoad();
            current.session.video.pause();
          } catch {
            // A fake or torn-down session may not support these.
          }
        }
        finish(side, 'failed', 'timed-out', `the stream did not end within ${Math.round(timeoutMs / 1000)} s`);
      }
    };
    const run = async (): Promise<void> => {
      timer = setTimeout(onTimeout, timeoutMs);
      const loaded = await loadRuntime(version);
      if (cancelled) return;
      if (!loaded.ok) {
        failAll('runtime-load-failed', loaded.error.kind);
        return;
      }
      const pinned = loaded.value;
      // Honest unsupported path: no session is created, so no player or observable record exists.
      if (!pinned.Hls.isSupported()) {
        report.setMse('unsupported');
        failAll('media-source-unsupported', MSE_UNSUPPORTED_REPLAY_MESSAGE);
        return;
      }
      report.setMse('supported');
      for (const [side, stream] of playable) {
        if (!open(pinned, side, stream)) {
          // One side could not be created. Do not play the other one alone.
          destroyAll();
          failAll('session-failed', 'the other side could not be created');
          return;
        }
      }
      for (const [side] of playable) {
        const current = live.get(side);
        if (current === undefined) continue;
        const started = current.session.start();
        if (started.ok) continue;
        destroyAll();
        if (started.error.kind === 'media-source-unsupported') {
          report.setMse('unsupported');
          failAll('media-source-unsupported', MSE_UNSUPPORTED_REPLAY_MESSAGE);
        } else {
          failAll('session-failed', started.error.kind);
        }
        return;
      }
    };
    void run().catch((cause: unknown) => {
      if (cancelled) return;
      destroyAll();
      failAll('session-failed', cause instanceof Error ? cause.message : 'the replay could not start');
    });
    return () => {
      cancelled = true;
      clearTimer();
      destroyAll();
      for (const side of SIDES) {
        const stream = side === 'broken' ? streams.broken : streams.patched;
        if (stream !== null) collector.clear(stream.playerId);
      }
      report.reset();
    };
  };
}

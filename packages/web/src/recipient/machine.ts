/**
 * Blind-replay state machine (task 17.1; Requirements 22.1, 22.2, 22.4; Architecture Invariant 2).
 *
 *     loading -> replaying -> revealing -> compared
 *        \____________\____________\______> error   (terminal)
 *
 * The reducer is pure and rejects every illegal event, so the order `loading -> replaying ->
 * revealing -> compared` is the only one reachable. `error` is terminal and is entered from
 * `loading`, `replaying`, or `revealing`. `replay-reset` (task 17.2, a runtime switch) keeps the state
 * at `replaying` and only marks the replay as not started, so it is legal before the reveal and never after.
 *
 * Effects live in `createBlindReplayMachine`:
 *  - `load` runs on `start()`. A failure moves to `error` and starts no playback.
 *  - `startReplay` (injected, task 17.2) runs on `beginReplay()`, only in `replaying`.
 *  - When both sides are done, the machine enters `revealing`, and only then asks the sealed holder
 *    for the expectation (`reveal()` refuses in every other state). `onReplayFinished` (injected,
 *    task 17.2) then runs the Comparator and calls `complete(comparison)`.
 *
 * The sealed holder is a local of `createBlindReplayMachine`. It is not a field of the machine or of
 * the view, so a component cannot reach it, and the view has no value in `revealed` before the
 * `revealing` transition.
 *
 * This module does not import the Comparator. The comparison result is carried as an opaque value.
 */
import type { SenderExpectation } from '@ghost-stream/core';
import { createSealedExpectation } from './sealed';
import type { SealedExpectation } from './sealed';
import type { LoadOutcome } from './entry';
import { REPLAY_SIDES } from './types';
import type {
  BlindReplayState,
  BlindReplayView,
  EntryInfo,
  MachineReplayContext,
  ProvenanceSummary,
  RecipientError,
  RecipientStreams,
  ReplaySide,
  SideOutcome,
} from './types';

// ---------------------------------------------------------------------------------------------
// Transition table

/** Legal state changes. Anything else is rejected. */
export const BLIND_REPLAY_TRANSITIONS: Readonly<Record<BlindReplayState, readonly BlindReplayState[]>> = {
  loading: ['replaying', 'error'],
  replaying: ['revealing', 'error'],
  revealing: ['compared', 'error'],
  compared: [],
  error: [],
};

export function canTransition(from: BlindReplayState, to: BlindReplayState): boolean {
  return BLIND_REPLAY_TRANSITIONS[from].includes(to);
}

// ---------------------------------------------------------------------------------------------
// Events and reducer

export type BlindReplayEvent =
  | {
      readonly type: 'loaded';
      readonly entry: EntryInfo;
      readonly streams: RecipientStreams;
      readonly provenance: ProvenanceSummary;
    }
  | { readonly type: 'failed'; readonly error: RecipientError }
  | { readonly type: 'replay-started' }
  | { readonly type: 'replay-reset' }
  | { readonly type: 'side-finished'; readonly side: ReplaySide; readonly outcome: 'ended' | 'failed' }
  | { readonly type: 'expectation-revealed'; readonly expectation: SenderExpectation }
  | { readonly type: 'comparison-done'; readonly comparison: unknown };

export interface IllegalTransition {
  readonly kind: 'IllegalTransition';
  readonly from: BlindReplayState;
  readonly event: BlindReplayEvent['type'];
  readonly message: string;
}

export type ReduceResult =
  | { readonly ok: true; readonly view: MachineView }
  | { readonly ok: false; readonly error: IllegalTransition };

/** The view type of this machine: the expectation is a `SenderExpectation`, the comparison is opaque. */
export type MachineView = BlindReplayView<SenderExpectation, unknown>;

export const INITIAL_VIEW: MachineView = Object.freeze({
  state: 'loading',
  failedAt: null,
  error: null,
  entry: null,
  streams: null,
  provenance: null,
  replay: Object.freeze({ started: false, broken: 'pending', patched: 'pending' }),
  revealed: null,
  comparison: null,
});

const illegal = (view: MachineView, event: BlindReplayEvent, why: string): ReduceResult => ({
  ok: false,
  error: {
    kind: 'IllegalTransition',
    from: view.state,
    event: event.type,
    message: `"${event.type}" is not allowed in "${view.state}": ${why}`,
  },
});

/** Pure. Returns the next view, or an `IllegalTransition` and no change. */
export function reduceBlindReplay(view: MachineView, event: BlindReplayEvent): ReduceResult {
  switch (event.type) {
    case 'loaded': {
      if (view.state !== 'loading') return illegal(view, event, 'only a loading session can finish loading');
      return {
        ok: true,
        view: {
          ...view,
          state: 'replaying',
          entry: event.entry,
          streams: event.streams,
          provenance: event.provenance,
          // A side without a stream has nothing to play, so it starts finished.
          replay: {
            started: false,
            broken: 'pending',
            patched: event.streams.patched === null ? 'skipped' : 'pending',
          },
        },
      };
    }
    case 'failed': {
      if (view.state === 'compared' || view.state === 'error') return illegal(view, event, 'the session is already over');
      return { ok: true, view: { ...view, state: 'error', failedAt: view.state, error: event.error } };
    }
    case 'replay-started': {
      if (view.state !== 'replaying') return illegal(view, event, 'a replay starts only while replaying');
      if (view.replay.started) return illegal(view, event, 'the replay already started');
      return { ok: true, view: { ...view, replay: { ...view.replay, started: true } } };
    }
    case 'replay-reset': {
      // Legal only before the reveal, so a reset can never expose the expectation or reuse a revealed run.
      if (view.state !== 'replaying') return illegal(view, event, 'a replay can be reset only while replaying');
      if (!view.replay.started) return illegal(view, event, 'the replay has not started');
      return {
        ok: true,
        view: {
          ...view,
          replay: {
            started: false,
            broken: 'pending',
            patched: view.streams?.patched === null ? 'skipped' : 'pending',
          },
        },
      };
    }
    case 'side-finished': {
      if (view.state !== 'replaying') return illegal(view, event, 'a side finishes only while replaying');
      if (!view.replay.started) return illegal(view, event, 'the replay has not started');
      if (view.replay[event.side] !== 'pending') return illegal(view, event, `the ${event.side} side is already done`);
      const replay = { ...view.replay, [event.side]: event.outcome as SideOutcome };
      const done = REPLAY_SIDES.every((side) => replay[side] !== 'pending');
      return { ok: true, view: { ...view, replay, state: done ? 'revealing' : 'replaying' } };
    }
    case 'expectation-revealed': {
      if (view.state !== 'revealing') return illegal(view, event, 'the expectation is revealed only while revealing');
      if (view.revealed !== null) return illegal(view, event, 'the expectation is already revealed');
      return { ok: true, view: { ...view, revealed: event.expectation } };
    }
    case 'comparison-done': {
      if (view.state !== 'revealing') return illegal(view, event, 'a comparison completes only while revealing');
      if (view.revealed === null) return illegal(view, event, 'the expectation is not revealed yet');
      return { ok: true, view: { ...view, state: 'compared', comparison: event.comparison } };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Machine

/** Given to `onReplayFinished` (task 17.2) when the machine enters `revealing`. */
export interface RevealedContext {
  readonly streams: RecipientStreams;
  /** The unsealed expectation. Present only from the `revealing` transition. */
  readonly expectation: SenderExpectation;
  /** Moves `revealing` to `compared` with the Comparator's result. */
  complete(comparison: unknown): void;
  /** Moves to `error`. */
  fail(error: RecipientError): void;
}

export interface BlindReplayDeps {
  /** Decodes or extracts the entry and regrafts the output. Never plays anything. */
  readonly load: () => Promise<LoadOutcome>;
  /** Plays both streams in independent sessions. May return a cleanup. Task 17.2. */
  readonly startReplay?: (context: MachineReplayContext) => void | (() => void);
  /** Runs when the machine enters `revealing`, after the expectation is unsealed. Task 17.2. */
  readonly onReplayFinished?: (context: RevealedContext) => void;
}

export type BeginReplayResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: IllegalTransition | { readonly kind: 'NoReplayDriver' } };

export interface BlindReplayMachine {
  getView(): MachineView;
  subscribe(listener: () => void): () => void;
  /** Starts loading. Idempotent. */
  start(): void;
  /** Whether a replay driver is attached. */
  readonly canReplay: boolean;
  /** Starts the replay. Legal once, only in `replaying`, and only with a driver. */
  beginReplay(): BeginReplayResult;
  /**
   * Stops the running replay (the driver destroys its sessions and clears their telemetry) and returns
   * to the not-started `replaying` state. Legal only while replaying, so it never follows the reveal.
   */
  resetReplay(): ReduceResult;
  /** Feeds one event through the reducer. Illegal events change nothing. */
  dispatch(event: BlindReplayEvent): ReduceResult;
  /** Cancels a pending load, stops the replay driver, and drops listeners. */
  dispose(): void;
}

export function createBlindReplayMachine(deps: BlindReplayDeps): BlindReplayMachine {
  let view: MachineView = INITIAL_VIEW;
  const listeners = new Set<() => void>();
  let started = false;
  let disposed = false;
  let stopReplay: (() => void) | null = null;
  // Closure-private. Never stored on `view`, never returned, never passed to a callback.
  let sealed: SealedExpectation | null = null;

  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const dispatch = (event: BlindReplayEvent): ReduceResult => {
    if (disposed) return illegal(view, event, 'the session was disposed');
    const result = reduceBlindReplay(view, event);
    if (!result.ok) return result;
    const before = view.state;
    view = result.view;
    emit();
    if (before !== 'revealing' && view.state === 'revealing') unseal();
    return result;
  };

  /** The only place the sealed holder is read, and only right after entering `revealing`. */
  const unseal = (): void => {
    const holder = sealed;
    if (holder === null) {
      dispatch({ type: 'failed', error: { kind: 'RecipientLoadFailure', message: 'no expectation holder' } });
      return;
    }
    const value = holder.reveal();
    if ('kind' in value) {
      dispatch({
        type: 'failed',
        error: { kind: 'RecipientLoadFailure', message: 'The sender expectation could not be revealed.' },
      });
      return;
    }
    dispatch({ type: 'expectation-revealed', expectation: value });
    const streams = view.streams;
    if (streams === null || view.revealed === null || deps.onReplayFinished === undefined) return;
    deps.onReplayFinished({
      streams,
      expectation: view.revealed,
      complete: (comparison) => void dispatch({ type: 'comparison-done', comparison }),
      fail: (error) => void dispatch({ type: 'failed', error }),
    });
  };

  const load = async (): Promise<void> => {
    let outcome: LoadOutcome;
    try {
      outcome = await deps.load();
    } catch (cause) {
      outcome = {
        ok: false,
        error: {
          kind: 'RecipientLoadFailure',
          message: cause instanceof Error ? cause.message : 'the entry could not be loaded',
        },
      };
    }
    if (disposed) return;
    if (!outcome.ok) {
      dispatch({ type: 'failed', error: outcome.error });
      return;
    }
    sealed = createSealedExpectation(outcome.expectationSource, () => view.state);
    dispatch({ type: 'loaded', entry: outcome.entry, streams: outcome.streams, provenance: outcome.provenance });
  };

  return {
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      if (started || disposed) return;
      started = true;
      void load();
    },
    canReplay: deps.startReplay !== undefined,
    beginReplay() {
      if (deps.startReplay === undefined) return { ok: false, error: { kind: 'NoReplayDriver' } };
      const streams = view.streams;
      const result = dispatch({ type: 'replay-started' });
      if (!result.ok) return result;
      if (streams === null) return { ok: true };
      const cleanup = deps.startReplay({
        streams,
        reportFinished: (side, outcome) => void dispatch({ type: 'side-finished', side, outcome }),
      });
      if (typeof cleanup === 'function') stopReplay = cleanup;
      return { ok: true };
    },
    resetReplay() {
      const result = dispatch({ type: 'replay-reset' });
      if (!result.ok) return result;
      const stop = stopReplay;
      stopReplay = null;
      stop?.();
      return result;
    },
    dispatch,
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      const stop = stopReplay;
      stopReplay = null;
      sealed = null;
      stop?.();
    },
  };
}

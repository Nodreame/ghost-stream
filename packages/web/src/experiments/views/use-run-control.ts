/**
 * Run state shared by the F2, F4 and F5 views (task 16.6).
 *
 * `phase` is derived, never stored, so it can only say what the trials and the last open attempt
 * actually did:
 *
 *   idle             no trial and no attempt in progress
 *   loading-runtime  `open()` calls are pending (the pinned runtime chunk is loading, or sessions starting)
 *   running          at least one trial has not reached a terminal phase
 *   finished         every trial reached `ended`, `error` or `timed-out`
 *   error            an open failed and no trial is live (for example Media Source Extensions are missing)
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Result } from '../../player';
import type { RuntimeVersion } from '../../telemetry/types';
import { isTerminalPhase } from './runner';
import type { RunnerError, Trial, TrialView } from './runner';
import type { ExperimentSessions } from './use-experiment-sessions';

export type RunPhase = 'idle' | 'loading-runtime' | 'running' | 'finished' | 'error';

export const RUN_PHASE_TEXT: Readonly<Record<RunPhase, string>> = {
  idle: 'idle',
  'loading-runtime': 'loading runtime',
  running: 'running',
  finished: 'finished',
  error: 'error',
};

export interface RunToken {
  /** `false` once a newer run, a reset or an unmount replaced this run. */
  readonly current: () => boolean;
}

export interface RunControl {
  readonly phase: RunPhase;
  /** A failed open, ready to show. `null` when none failed. */
  readonly error: string | null;
  /** `true` while `open()` calls of the current run are pending. */
  readonly opening: boolean;
  /** Destroys every trial of this view and marks the run as opening. */
  begin(): RunToken;
  /** Records the outcome of the `open()` calls of one run. A `cancelled` result is not an error. */
  settle(token: RunToken, results: readonly Result<Trial, RunnerError>[]): void;
  /** Destroys every trial and returns to idle. */
  reset(): void;
}

export function derivePhase(
  trials: readonly TrialView[],
  state: { readonly opening: boolean; readonly error: string | null },
): RunPhase {
  if (state.opening) return 'loading-runtime';
  if (trials.length === 0) return state.error !== null ? 'error' : 'idle';
  return trials.every((t) => isTerminalPhase(t.phase)) ? 'finished' : 'running';
}

export function useRunControl(sessions: ExperimentSessions, selectedRuntime: RuntimeVersion | null): RunControl {
  const { runner, trials } = sessions;
  const [state, setState] = useState<{ opening: boolean; error: string | null }>({ opening: false, error: null });
  const runId = useRef(0);

  // An unmounted view must not apply a late result.
  useEffect(() => {
    return () => {
      runId.current++;
    };
  }, []);

  // A runtime switch destroys the previous players and their telemetry before the next measurement
  // (Requirement 20.5). No new session starts until the user presses Run again.
  const lastRuntime = useRef(selectedRuntime);
  useEffect(() => {
    if (lastRuntime.current === selectedRuntime) return;
    lastRuntime.current = selectedRuntime;
    runId.current++;
    runner.destroyAll();
    setState({ opening: false, error: null });
  }, [runner, selectedRuntime]);

  const begin = useCallback((): RunToken => {
    const id = ++runId.current;
    runner.destroyAll();
    setState({ opening: true, error: null });
    return { current: () => runId.current === id };
  }, [runner]);

  const settle = useCallback((token: RunToken, results: readonly Result<Trial, RunnerError>[]): void => {
    if (!token.current()) return;
    const failure = results.find((r) => !r.ok && r.error.kind !== 'cancelled');
    setState({ opening: false, error: failure !== undefined && !failure.ok ? failure.error.message : null });
  }, []);

  const reset = useCallback((): void => {
    runId.current++;
    runner.destroyAll();
    setState({ opening: false, error: null });
  }, [runner]);

  return { phase: derivePhase(trials, state), error: state.error, opening: state.opening, begin, settle, reset };
}

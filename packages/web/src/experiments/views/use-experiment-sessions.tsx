/**
 * `useExperimentSessions()` (task 16.6): the lifetime of one view's player trials.
 *
 * It builds one `ExperimentRunner` over the shared Telemetry_Collector, hands the view the live
 * snapshot of its trials, and destroys every trial when the view unmounts. A view therefore cannot
 * leak a player, and two views never share a runner, a `<video>` or a `playerId` slot.
 *
 * Dependency injection: `ExperimentRunnerProvider` supplies `loadRuntime`, `createSession` and
 * `maxRunMs`, the same seam the comparison engine has, so tests run without Media Source Extensions.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useTelemetry } from '../../telemetry/react';
import { createExperimentRunner } from './runner';
import type { ExperimentRunnerOptions, Runner, TrialView } from './runner';

const OptionsContext = createContext<ExperimentRunnerOptions>({});

export function ExperimentRunnerProvider(props: { readonly value: ExperimentRunnerOptions; readonly children: ReactNode }) {
  return createElement(OptionsContext.Provider, { value: props.value }, props.children);
}

export interface ExperimentSessions {
  readonly runner: Runner;
  /** Live trials of this view, in the order they opened. */
  readonly trials: readonly TrialView[];
  /** The view of one trial, or `null` when it has none. */
  readonly trialView: (playerId: string) => TrialView | null;
  /** Callback ref for the element that shows one trial's `<video>`. */
  readonly hostRef: (playerId: string) => (element: HTMLElement | null) => void;
  /** The element registered for `playerId`, or `null`. Read at Run time, never during render. */
  readonly hostFor: (playerId: string) => HTMLElement | null;
}

export function useExperimentSessions(): ExperimentSessions {
  const collector = useTelemetry();
  const options = useContext(OptionsContext);
  const [runner] = useState<Runner>(() => createExperimentRunner({ collector, ...options }));

  useEffect(() => () => runner.destroyAll(), [runner]);

  const snapshot = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot);

  const hosts = useRef(new Map<string, HTMLElement>());
  const refs = useRef(new Map<string, (element: HTMLElement | null) => void>());
  const hostRef = useCallback((playerId: string) => {
    let ref = refs.current.get(playerId);
    if (ref === undefined) {
      ref = (element) => {
        if (element === null) hosts.current.delete(playerId);
        else hosts.current.set(playerId, element);
      };
      refs.current.set(playerId, ref);
    }
    return ref;
  }, []);
  const hostFor = useCallback((playerId: string) => hosts.current.get(playerId) ?? null, []);
  const trialView = useCallback(
    (playerId: string) => snapshot.trials.find((t) => t.playerId === playerId) ?? null,
    [snapshot],
  );

  return { runner, trials: snapshot.trials, trialView, hostRef, hostFor };
}

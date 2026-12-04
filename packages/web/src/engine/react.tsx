/**
 * React bridge for the comparison engine (task 16.3).
 *
 * `useComparisonEngine()` is mounted once by `AppShell`. It builds the engine from the Workbench
 * store, the shared Telemetry_Collector, the two video slots, the initial state, and the active
 * left source, then connects it for the lifetime of the shell. Children read the engine through
 * `useEngineHandle()`.
 */
import { createContext, createElement, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useTelemetry } from '../telemetry/react';
import { useInitialState } from '../ui/use-initial-state';
import { useVideoSlots } from '../ui/video-slots';
import { useWorkbenchStore } from '../ui/store';
import { useSources } from '../sources';
import { createEngine, IDLE_ENGINE_VIEW } from './engine';
import type { CreateSession, Engine, EngineInputs, EngineView, LoadRuntime, SideId } from './types';

export interface ComparisonEngineOptions {
  /** Injectable for tests. Defaults to the lazy pinned runtime loader. */
  readonly loadRuntime?: LoadRuntime;
  /** Injectable for tests. Defaults to `createPlayerSession`. */
  readonly createSession?: CreateSession;
  /** `false` (recipient mode) keeps the engine idle and destroys any session. Default `true`. */
  readonly enabled?: boolean;
}

export interface EngineHandle {
  readonly view: EngineView;
  tapToStart(side: SideId): void;
}

const NO_HANDLE: EngineHandle = { view: IDLE_ENGINE_VIEW, tapToStart: () => undefined };
const EngineContext = createContext<EngineHandle>(NO_HANDLE);

export function EngineProvider(props: { readonly value: EngineHandle; readonly children: ReactNode }) {
  return createElement(EngineContext.Provider, { value: props.value }, props.children);
}

/** The engine view and its actions. Outside a provider it is the idle view. */
export function useEngineHandle(): EngineHandle {
  return useContext(EngineContext);
}

export function useEngineView(): EngineView {
  return useContext(EngineContext).view;
}

export function useComparisonEngine(options: ComparisonEngineOptions = {}): EngineHandle {
  const store = useWorkbenchStore();
  const collector = useTelemetry();
  const slots = useVideoSlots();
  const initial = useInitialState();
  const source = useSources();
  const enabled = options.enabled ?? true;

  const inputs = useMemo<EngineInputs>(() => {
    const ready = initial.status === 'ready';
    return {
      status: initial.status,
      left: ready
        ? { vfs: source.vfs, playlistUrl: source.playlistUrl, kind: source.kind, ready: source.status === 'ready' }
        : null,
      ghost: ready ? { vfs: initial.state.ghostVfs, playlistUrl: initial.state.playlistUrls.ghost } : null,
      patched: ready ? { vfs: initial.state.patchedVfs, playlistUrl: initial.state.playlistUrls.patched } : null,
      videos: { left: null, right: null },
    };
  }, [initial, source.status, source.vfs, source.playlistUrl, source.kind]);

  // The engine reads inputs lazily at Play time. Video elements are read from the slot refs then.
  const inputsRef = useRef<EngineInputs>(inputs);
  inputsRef.current = inputs;

  const [engine] = useState<Engine>(() =>
    createEngine({
      store,
      collector,
      getInputs: () => ({
        ...inputsRef.current,
        videos: { left: slots.left.current, right: slots.right.current },
      }),
      ...(options.loadRuntime !== undefined ? { loadRuntime: options.loadRuntime } : {}),
      ...(options.createSession !== undefined ? { createSession: options.createSession } : {}),
    }),
  );

  useEffect(() => {
    if (!enabled) {
      engine.reset();
      return undefined;
    }
    engine.connect();
    return () => engine.disconnect();
  }, [engine, enabled]);

  // A Play pressed before the streams were ready resumes when they are.
  useEffect(() => {
    engine.inputsChanged();
  }, [engine, inputs]);

  const view = useSyncExternalStore(engine.subscribe, engine.getView, engine.getView);
  return useMemo<EngineHandle>(() => ({ view, tapToStart: (side) => engine.tapToStart(side) }), [view, engine]);
}

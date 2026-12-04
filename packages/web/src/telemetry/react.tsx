/**
 * React bridge for the shared Telemetry_Collector (task 16.4; Requirements 18.4, 21.2).
 *
 * ## Contract for the playback engine (task 16.3)
 *
 * There is exactly ONE `TelemetryCollector` per Workbench. The UI reads it through
 * `useTelemetry()` / `useTelemetryRecords()`; the playback engine WRITES to the same instance:
 *
 *  - the left player (CONFIDENTIAL sample) attaches with `playerId: 'left'`,
 *  - the right player (Ghost Donor) attaches with `playerId: 'right'`,
 *
 * through `collector.attachMedia(video, { playerId, runtimeVersion })` and
 * `collector.attachHls(hls, Hls.Events, { playerId, runtimeVersion })`. `LEFT_PLAYER_ID` and
 * `RIGHT_PLAYER_ID` are the canonical constants. The engine supplies its collector either by
 * mounting `<TelemetryProvider collector={...}>` or by passing `telemetry` to `<AppShell>`.
 *
 * The UI never writes observations. Only records the collector itself produced from a real media
 * element or `hls.js` instance can appear in the presented lane, so nothing here can synthesize a
 * symptom (Architecture Invariant 2).
 *
 * ## Update rate
 *
 * `requestVideoFrameCallback` fires up to 60 times per second per player. Hooks therefore
 * coalesce collector notifications: at most one React update per `DEFAULT_THROTTLE_MS`. The
 * throttle timer is cleared when the component unmounts, and the collector listener is removed.
 */
import { createContext, createElement, useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { TelemetryCollector } from './collector';
import type { EvidenceLayer, TelemetryKind, TelemetryRecord } from './types';

/** Canonical player IDs shared by the UI and the playback engine. */
export const LEFT_PLAYER_ID = 'left';
export const RIGHT_PLAYER_ID = 'right';

/** Coalescing window for collector notifications. Smooth for the eye, cheap for React. */
export const DEFAULT_THROTTLE_MS = 100;

const TelemetryContext = createContext<TelemetryCollector | null>(null);

export interface TelemetryProviderProps {
  /** Share a collector with the playback engine or a test. Defaults to a new collector. */
  readonly collector?: TelemetryCollector;
  readonly children: ReactNode;
}

export function TelemetryProvider({ collector, children }: TelemetryProviderProps) {
  const [own] = useState(() => collector ?? new TelemetryCollector());
  return createElement(TelemetryContext.Provider, { value: collector ?? own }, children);
}

/** The shared collector. Throws outside a `<TelemetryProvider>` so a missing wire is loud. */
export function useTelemetry(): TelemetryCollector {
  const collector = useContext(TelemetryContext);
  if (collector === null) throw new Error('useTelemetry must be used inside <TelemetryProvider>');
  return collector;
}

/** Declarative record filter. Every given field must match. */
export interface TelemetryFilterSpec {
  readonly playerId?: string;
  readonly layers?: readonly EvidenceLayer[];
  readonly kinds?: readonly TelemetryKind[];
}

export type TelemetryFilter = TelemetryFilterSpec | ((record: TelemetryRecord) => boolean);

function matches(spec: TelemetryFilterSpec, record: TelemetryRecord): boolean {
  if (spec.playerId !== undefined && record.playerId !== spec.playerId) return false;
  if (spec.layers !== undefined && !spec.layers.includes(record.layer)) return false;
  if (spec.kinds !== undefined && !spec.kinds.includes(record.kind)) return false;
  return true;
}

export interface ThrottledSubscription {
  readonly subscribe: (onChange: () => void) => () => void;
}

/**
 * Builds a `useSyncExternalStore` subscribe function over `collector.subscribe` that notifies at
 * most once per `intervalMs` (trailing edge). The returned unsubscribe removes the collector
 * listener AND cancels the pending timer, so nothing fires after unmount.
 */
export function createThrottledSubscribe(
  collector: TelemetryCollector,
  intervalMs: number = DEFAULT_THROTTLE_MS,
): (onChange: () => void) => () => void {
  return (onChange) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = collector.subscribe(() => {
      if (intervalMs <= 0) {
        onChange();
        return;
      }
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        onChange();
      }, intervalMs);
    });
    return () => {
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  };
}

/**
 * Subscribes to the shared collector's records, throttled. The snapshot is `collector.records`,
 * which the collector keeps referentially stable between changes, so filtering happens in a memo
 * (never inside `getSnapshot`).
 */
export function useTelemetryRecords(
  filter?: TelemetryFilter,
  options: { readonly throttleMs?: number } = {},
): readonly TelemetryRecord[] {
  const collector = useTelemetry();
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const subscribe = useMemo(() => createThrottledSubscribe(collector, throttleMs), [collector, throttleMs]);
  const getSnapshot = useCallback(() => collector.records, [collector]);
  const all = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // A declarative spec is keyed by value so an inline object does not defeat the memo.
  const specKey =
    filter === undefined || typeof filter === 'function'
      ? null
      : `${filter.playerId ?? '*'}|${(filter.layers ?? []).join(',')}|${(filter.kinds ?? []).join(',')}`;
  return useMemo(() => {
    if (filter === undefined) return all;
    if (typeof filter === 'function') return all.filter(filter);
    return all.filter((record) => matches(filter, record));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, specKey, typeof filter === 'function' ? filter : null]);
}

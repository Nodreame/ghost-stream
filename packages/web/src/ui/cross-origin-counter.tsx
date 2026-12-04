/**
 * Cross-origin request counter display (task 16.1; Requirements 19.4, 19.5).
 * Reads the live `createCrossOriginCounter` from the telemetry module. Zero is shown in emerald; any
 * positive count is a crimson alert.
 */
import { useEffect, useRef, useState } from 'react';
import { createCrossOriginCounter } from '../telemetry';
import type { CrossOriginSnapshot, PerformanceSource } from '../telemetry';
import { useWorkbench } from './store';

const ZERO: CrossOriginSnapshot = { count: 0, entries: [] };

export interface CrossOriginCounterProps {
  /** Page origin. Defaults to `location.origin`. */
  readonly origin?: string;
  /** Resource timing source. Defaults to the browser Performance API. Injectable for tests. */
  readonly source?: PerformanceSource;
}

export function CrossOriginCounter({ origin, source }: CrossOriginCounterProps) {
  const [snapshot, setSnapshot] = useState<CrossOriginSnapshot>(ZERO);
  const playbackState = useWorkbench((s) => s.playbackState);

  // The counter is created per effect run, so StrictMode's mount/unmount/mount cycle is clean.
  const counterRef = useRef<ReturnType<typeof createCrossOriginCounter> | null>(null);
  useEffect(() => {
    const counter = createCrossOriginCounter(origin, source);
    counterRef.current = counter;
    setSnapshot({ count: counter.count, entries: counter.entries });
    const unsubscribe = counter.subscribe(setSnapshot);
    return () => {
      unsubscribe();
      counter.dispose();
      counterRef.current = null;
    };
  }, [origin, source]);

  // Re-read after playback state changes, in case an entry arrived between observer callbacks.
  useEffect(() => {
    counterRef.current?.refresh();
  }, [playbackState]);

  const alert = snapshot.count > 0;
  const noun = snapshot.count === 1 ? 'request' : 'requests';
  return (
    <div
      className={`xo-counter ${alert ? 'xo-counter-alert' : 'xo-counter-ok'}`}
      data-testid="cross-origin-counter"
      data-count={snapshot.count}
      role={alert ? 'alert' : 'status'}
      aria-label={`Cross-origin requests: ${snapshot.count}`}
      title={alert ? snapshot.entries.slice(0, 3).join('\n') : 'Every file is served from this page. Nothing leaves the browser.'}
    >
      <span className="xo-dot" aria-hidden="true" />
      <span className="telemetry">
        <b data-testid="cross-origin-count">{snapshot.count}</b> cross-origin {noun}
      </span>
    </div>
  );
}

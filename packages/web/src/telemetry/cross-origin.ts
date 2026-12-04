/**
 * Cross-origin request counter (Requirements 19.4, 19.5).
 *
 * Counts `PerformanceResourceTiming` entries whose URL origin differs from the page origin. The
 * Workbench displays the number; it must read zero for load, play, and export of every preset.
 *
 * What counts as same-origin (and therefore is NOT counted):
 *  - Assets served by the Workbench itself, including the bundled `hls.min.js` runtimes and donor
 *    assets: they load from the page origin.
 *  - `blob:` and `data:` URLs (same-document objects such as MediaSource object URLs, and inlined
 *    assets). `about:` is excluded for the same reason.
 * An entry name that cannot be parsed is counted, so the counter fails toward reporting.
 */

/** The fields of a `PerformanceResourceTiming` the counter reads. */
export interface ResourceEntryLike {
  readonly name: string;
  readonly startTime?: number;
}

/** Injectable source of resource timing entries. */
export interface PerformanceSource {
  /** Entries recorded so far. */
  getEntries(): readonly ResourceEntryLike[];
  /** Subscribes to new entries. Returns an unsubscribe function. Optional. */
  observe?(onEntries: (entries: readonly ResourceEntryLike[]) => void): () => void;
}

export interface CrossOriginSnapshot {
  readonly count: number;
  /** Offending resource names, in first-seen order. */
  readonly entries: readonly string[];
}

export interface CrossOriginCounter {
  readonly count: number;
  readonly entries: readonly string[];
  subscribe(listener: (snapshot: CrossOriginSnapshot) => void): () => void;
  /** Re-reads the source. Useful after a long-running operation such as an export. */
  refresh(): void;
  dispose(): void;
}

const SAME_DOCUMENT_PROTOCOLS: ReadonlySet<string> = new Set(['blob:', 'data:', 'about:']);

/** True when `name` is a cross-origin resource relative to `pageOrigin`. */
export function isCrossOrigin(name: string, pageOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(name, pageOrigin === 'null' ? undefined : pageOrigin);
  } catch {
    return true;
  }
  if (SAME_DOCUMENT_PROTOCOLS.has(url.protocol)) return false;
  return url.origin !== pageOrigin;
}

/** Default source: `performance.getEntriesByType('resource')` plus a `PerformanceObserver`. */
export function createBrowserPerformanceSource(): PerformanceSource {
  return {
    getEntries: () => performance.getEntriesByType('resource'),
    observe(onEntries) {
      if (typeof PerformanceObserver === 'undefined') return () => undefined;
      let observer: PerformanceObserver;
      try {
        observer = new PerformanceObserver((list) => onEntries(list.getEntries()));
        observer.observe({ type: 'resource' });
      } catch {
        return () => undefined;
      }
      return () => observer.disconnect();
    },
  };
}

export function createCrossOriginCounter(
  origin: string = location.origin,
  source: PerformanceSource = createBrowserPerformanceSource(),
): CrossOriginCounter {
  const seen = new Set<string>();
  const offenders: string[] = [];
  const listeners = new Set<(snapshot: CrossOriginSnapshot) => void>();

  const ingest = (entries: readonly ResourceEntryLike[]): void => {
    let changed = false;
    for (const entry of entries) {
      const key = `${entry.name}|${entry.startTime ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (isCrossOrigin(entry.name, origin)) {
        offenders.push(entry.name);
        changed = true;
      }
    }
    if (changed) {
      const snapshot = { count: offenders.length, entries: [...offenders] };
      for (const listener of [...listeners]) {
        try {
          listener(snapshot);
        } catch {
          // A faulty listener must not stop counting.
        }
      }
    }
  };

  // Observe first, then read, so an entry arriving in between is not missed. Dedup handles overlap.
  const unobserve = source.observe?.(ingest);
  ingest(source.getEntries());

  return {
    get count() {
      return offenders.length;
    },
    get entries() {
      return [...offenders];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh() {
      ingest(source.getEntries());
    },
    dispose() {
      unobserve?.();
      listeners.clear();
    },
  };
}

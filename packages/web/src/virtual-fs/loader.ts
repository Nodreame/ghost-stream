/**
 * Virtual_Loader: a custom hls.js `Loader` that serves every request from an
 * in-memory {@link VirtualFS} (Requirements 19.1, 19.2, 20.3).
 *
 * Invariant 4 (zero outbound network): this module contains no network API at
 * all. A path that is absent from the map fails LOCALLY with a diagnostic naming
 * the missing URI; there is no remote fallback of any kind.
 *
 * The same class shape is accepted by both pinned runtimes (hls.js 1.6.13 and
 * 1.7.4); only the structural `Loader` contract is relied upon.
 */
import type { Loader, LoaderCallbacks, LoaderConfiguration, LoaderContext, LoaderStats } from 'hls.js';
import { resolveVfsPath, type VirtualFS, type VfsPathResult } from './paths';

export interface VirtualLoaderHooks {
  /** A request was issued; `path` is the normalized path (or the raw URI when it cannot be normalized). */
  onRequest?(path: string): void;
  /** The request failed locally; `diagnostic` is the exact text handed to hls.js. */
  onMissing?(path: string, diagnostic: string): void;
  /** The request was satisfied from memory; `bytes` is what was delivered (after any range slice). */
  onLoaded?(path: string, bytes: Uint8Array): void;
}

export type VirtualLoaderClass = new (config?: unknown) => Loader<LoaderContext>;

/** Context types that always carry playlist/manifest text. */
const TEXT_CONTEXT_TYPES: ReadonlySet<string> = new Set([
  'manifest',
  'level',
  'audioTrack',
  'subtitleTrack',
  'steering-manifest',
  'interstitial-asset-list',
]);

const utf8 = new TextDecoder('utf-8');

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function defer(fn: () => void): void {
  if (typeof queueMicrotask === 'function') queueMicrotask(fn);
  else void Promise.resolve().then(fn);
}

function createStats(): LoaderStats {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

function safely(fn: (() => void) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {
    // Observer failures must never change loader behaviour.
  }
}

function wantsText(context: LoaderContext): boolean {
  const responseType = context.responseType;
  if (responseType === 'text') return true;
  if (responseType === 'arraybuffer' || responseType === 'json') return false;
  const type = (context as { type?: unknown }).type;
  return typeof type === 'string' && TEXT_CONTEXT_TYPES.has(type);
}

function describeUnresolvable(result: Extract<VfsPathResult, { ok: false }>): string {
  // Never echo the raw URI here: it may carry a customer CDN host or token.
  return result.reason === 'unsupported-scheme'
    ? `<unresolvable: unsupported scheme "${result.scheme}:">`
    : '<unresolvable: empty path>';
}

/**
 * Builds a loader class bound to one player's `vfs` and `hooks`. Call it once
 * per player and pass the result as `config.loader`; two players therefore never
 * share a map, hooks closure, or per-request stats (Requirement 20.3).
 */
export function createVirtualLoaderClass(vfs: VirtualFS, hooks: VirtualLoaderHooks = {}): VirtualLoaderClass {
  return class VirtualLoader implements Loader<LoaderContext> {
    context: LoaderContext | null = null;
    stats: LoaderStats = createStats();

    private callbacks: LoaderCallbacks<LoaderContext> | null = null;
    private pending = false;
    private destroyed = false;
    /** Incremented on every load/abort so stale microtasks can recognise themselves. */
    private generation = 0;

    // The hls.js config argument is accepted for signature compatibility only.
    constructor(_config?: unknown) {}

    load(context: LoaderContext, _config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      if (this.destroyed) return;
      if (this.pending) this.cancel(false);
      this.context = context;
      this.callbacks = callbacks;
      this.pending = true;
      const generation = ++this.generation;
      const stats = (this.stats = createStats());
      stats.loading.start = now();

      const resolved = resolveVfsPath(context.url);
      const requested = resolved.ok ? resolved.path : describeUnresolvable(resolved);
      safely(() => hooks.onRequest?.(requested));

      defer(() => {
        if (!this.pending || generation !== this.generation) return;
        this.deliver(context, callbacks, stats, resolved, requested);
      });
    }

    abort(): void {
      if (!this.pending) return;
      const callbacks = this.callbacks;
      const context = this.context;
      this.cancel(true);
      if (callbacks?.onAbort && context) callbacks.onAbort(this.stats, context, null);
    }

    destroy(): void {
      this.destroyed = true;
      if (this.pending) this.cancel(true);
      this.callbacks = null;
      this.context = null;
    }

    getCacheAge(): number | null {
      return null;
    }

    getResponseHeader(_name: string): string | null {
      return null;
    }

    private cancel(markAborted: boolean): void {
      this.pending = false;
      this.generation++;
      if (markAborted) {
        this.stats.aborted = true;
        this.stats.loading.end = now();
      }
    }

    private fail(
      code: number,
      text: string,
      path: string,
      context: LoaderContext,
      callbacks: LoaderCallbacks<LoaderContext>,
      stats: LoaderStats,
    ): void {
      this.pending = false;
      stats.loading.first = stats.loading.end = Math.max(now(), stats.loading.start);
      safely(() => hooks.onMissing?.(path, text));
      callbacks.onError({ code, text }, context, null, stats);
    }

    private deliver(
      context: LoaderContext,
      callbacks: LoaderCallbacks<LoaderContext>,
      stats: LoaderStats,
      resolved: VfsPathResult,
      requested: string,
    ): void {
      if (!resolved.ok) {
        this.fail(404, `missing URI: ${requested}`, requested, context, callbacks, stats);
        return;
      }
      const path = resolved.path;
      const bytes = vfs.get(path);
      if (!bytes) {
        this.fail(404, `missing URI: ${path}`, path, context, callbacks, stats);
        return;
      }

      let slice: Uint8Array;
      const { rangeStart, rangeEnd } = context;
      // hls.js fills every fragment context with `rangeStart: 0, rangeEnd: 0` and its own XHR and
      // fetch loaders send a Range header only when `rangeEnd` is truthy. A zero end therefore means
      // "no byte range", not an empty range. (Found by a real-browser run in task 16.3.)
      const hasRange = rangeEnd === undefined ? (rangeStart ?? 0) > 0 : rangeEnd > 0;
      if (hasRange) {
        const start = rangeStart ?? 0;
        // hls.js ranges are [rangeStart, rangeEnd) and a server clamps the end to the resource size.
        const end = Math.min(rangeEnd ?? bytes.byteLength, bytes.byteLength);
        if (!(start >= 0) || start >= bytes.byteLength || end <= start) {
          this.fail(
            416,
            `range not satisfiable: ${path} [${start}, ${rangeEnd ?? 'end'}) of ${bytes.byteLength} bytes`,
            path,
            context,
            callbacks,
            stats,
          );
          return;
        }
        slice = bytes.slice(start, end); // copy: the delivered buffer is never the stored one
      } else {
        slice = bytes.slice();
      }

      let data: string | ArrayBuffer | object;
      if (wantsText(context)) {
        data = utf8.decode(slice);
      } else if (context.responseType === 'json') {
        try {
          data = JSON.parse(utf8.decode(slice)) as object;
        } catch {
          this.fail(422, `invalid JSON in virtual file: ${path}`, path, context, callbacks, stats);
          return;
        }
      } else {
        data = slice.buffer as ArrayBuffer;
      }

      this.pending = false;
      const t = Math.max(now(), stats.loading.start);
      stats.loading.first = t;
      stats.loading.end = t;
      stats.loaded = slice.byteLength;
      stats.total = slice.byteLength;
      safely(() => hooks.onLoaded?.(path, slice));
      callbacks.onSuccess({ url: context.url, data, code: 200 }, stats, context, null);
    }
  };
}

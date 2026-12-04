import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HlsConfig as Hls174Config, LoaderCallbacks, LoaderContext, LoaderStats } from 'hls.js';
import type { HlsConfig as Hls1613Config } from 'hls-v16';
import {
  createVirtualLoaderClass,
  normalizeToVfsPath,
  resolveAgainst,
  type VirtualFS,
  type VirtualLoaderHooks,
} from '../virtual-fs';
import loaderSource from '../virtual-fs/loader.ts?raw';
import pathsSource from '../virtual-fs/paths.ts?raw';

const enc = new TextEncoder();

function makeVfs(entries: Record<string, string | Uint8Array>): VirtualFS {
  const vfs: VirtualFS = new Map();
  for (const [k, v] of Object.entries(entries)) vfs.set(k, typeof v === 'string' ? enc.encode(v) : v);
  return vfs;
}

type Spies = {
  onSuccess: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  onTimeout: ReturnType<typeof vi.fn>;
  onAbort: ReturnType<typeof vi.fn>;
};

function makeCallbacks(): { cb: LoaderCallbacks<LoaderContext>; spies: Spies } {
  const spies: Spies = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
  return { cb: spies as unknown as LoaderCallbacks<LoaderContext>, spies };
}

const CONFIG = {} as never;

function ctx(
  url: string,
  extra: { responseType?: string; type?: string; rangeStart?: number; rangeEnd?: number } = {},
): LoaderContext {
  return { url, responseType: 'arraybuffer', ...extra } as unknown as LoaderContext;
}

/** Runs one request to completion and resolves once a terminal callback fired. */
async function run(
  Loader: ReturnType<typeof createVirtualLoaderClass>,
  context: LoaderContext,
): Promise<{ spies: Spies; loader: InstanceType<typeof Loader> }> {
  const { cb, spies } = makeCallbacks();
  const loader = new Loader();
  loader.load(context, CONFIG, cb);
  await new Promise((r) => setTimeout(r, 0));
  return { spies, loader };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('normalizeToVfsPath (Requirement 19.3)', () => {
  it('strips scheme, host, query and hash from absolute CDN URLs', () => {
    expect(normalizeToVfsPath('https://cdn.example.com/a/b/s1.m4s?token=x')).toBe('a/b/s1.m4s');
    expect(normalizeToVfsPath('http://user:pw@cdn.example.com:8443/a/b/s1.m4s#frag')).toBe('a/b/s1.m4s');
    expect(normalizeToVfsPath('HTTPS://CDN.example.com/x.m3u8')).toBe('x.m3u8');
    expect(normalizeToVfsPath('//cdn.example.com/a/s.m4s')).toBe('a/s.m4s');
    expect(normalizeToVfsPath('https://cdn.example.com')).toBeNull();
  });

  it('resolves relative URIs against a base directory (plain path or absolute URL)', () => {
    expect(normalizeToVfsPath('seg/s1.m4s', 'a/b')).toBe('a/b/seg/s1.m4s');
    expect(normalizeToVfsPath('../init.mp4', 'a/b/')).toBe('a/init.mp4');
    expect(normalizeToVfsPath('s1.m4s', 'https://cdn.example.com/a/b/')).toBe('a/b/s1.m4s');
    expect(normalizeToVfsPath('/root.m4s', 'a/b')).toBe('root.m4s');
    expect(normalizeToVfsPath('https://other.example.com/z.m4s', 'a/b')).toBe('z.m4s');
  });

  it('clamps `..` at the root and ignores `.` and empty segments', () => {
    expect(normalizeToVfsPath('../../../etc/passwd')).toBe('etc/passwd');
    expect(normalizeToVfsPath('https://h/a/../../b/./c//d.m4s')).toBe('b/c/d.m4s');
    expect(normalizeToVfsPath('%2e%2e/%2E%2e/x.m4s')).toBe('x.m4s');
    expect(normalizeToVfsPath('/./')).toBeNull();
  });

  it('percent-decodes safely, keeping malformed escapes literal', () => {
    expect(normalizeToVfsPath('https://h/a%20b/c%2Bd.m4s')).toBe('a b/c+d.m4s');
    expect(normalizeToVfsPath('bad%E0%A4%A.m4s')).toBe('bad%E0%A4%A.m4s');
  });

  it('accepts vfs:, blob: and data: and flags every other scheme', () => {
    expect(normalizeToVfsPath('vfs:a/b.m4s')).toBe('a/b.m4s');
    expect(normalizeToVfsPath('vfs:///a/b.m4s?x')).toBe('a/b.m4s');
    expect(normalizeToVfsPath('blob:https://h/uuid-1')).toBe('blob:https://h/uuid-1');
    expect(normalizeToVfsPath('data:text/plain;base64,AAAA')).toBe('data:text/plain;base64,AAAA');
    expect(normalizeToVfsPath('ftp://h/a.m4s')).toBeNull();
    expect(normalizeToVfsPath('file:///etc/passwd')).toBeNull();
    expect(normalizeToVfsPath('javascript:alert(1)')).toBeNull();
  });

  it('resolveAgainst drops the base file name', () => {
    expect(resolveAgainst('https://cdn.example.com/a/b/index.m3u8?t=1', 's1.m4s')).toBe('a/b/s1.m4s');
    expect(resolveAgainst('index.m3u8', 'v/s1.m4s')).toBe('v/s1.m4s');
    expect(resolveAgainst('a/index.m3u8', '/abs.m4s')).toBe('abs.m4s');
    expect(resolveAgainst('ftp://h/a/i.m3u8', 's.m4s')).toBeNull();
  });
});

describe('VirtualLoader: present URIs (Requirement 19.1)', () => {
  it('serves playlists as text and fragments as byte-identical ArrayBuffer copies', async () => {
    const seg = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const vfs = makeVfs({ 'a/index.m3u8': '#EXTM3U\n#EXT-X-ENDLIST\n', 'a/s1.m4s': seg });
    const onLoaded = vi.fn();
    const Loader = createVirtualLoaderClass(vfs, { onLoaded });

    const text = await run(Loader, ctx('https://cdn.example.com/a/index.m3u8?sig=1', { responseType: 'text' }));
    expect(text.spies.onSuccess).toHaveBeenCalledTimes(1);
    const [res, stats] = text.spies.onSuccess.mock.calls[0] as [{ url: string; data: unknown }, LoaderStats];
    expect(res.data).toBe('#EXTM3U\n#EXT-X-ENDLIST\n');
    expect(res.url).toBe('https://cdn.example.com/a/index.m3u8?sig=1');
    expect(stats.loaded).toBe(stats.total);
    expect(stats.loaded).toBe(23);
    expect(stats.loading.end).toBeGreaterThanOrEqual(stats.loading.first);
    expect(stats.loading.first).toBeGreaterThanOrEqual(stats.loading.start);
    expect(stats.aborted).toBe(false);

    const frag = await run(Loader, ctx('a/s1.m4s'));
    const data = (frag.spies.onSuccess.mock.calls[0] as [{ data: ArrayBuffer }])[0].data;
    expect(data).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(data)).toEqual(seg);
    expect(onLoaded).toHaveBeenLastCalledWith('a/s1.m4s', seg);
    // A copy, so the stored bytes survive detachment/mutation by the consumer.
    new Uint8Array(data)[0] = 99;
    expect(vfs.get('a/s1.m4s')![0]).toBe(1);
    expect(frag.spies.onError).not.toHaveBeenCalled();
  });

  it('treats manifest/level context types as text when responseType is not set', async () => {
    const Loader = createVirtualLoaderClass(makeVfs({ 'm.m3u8': '#EXTM3U' }));
    const { spies } = await run(Loader, ctx('m.m3u8', { responseType: '', type: 'level' }));
    expect((spies.onSuccess.mock.calls[0] as [{ data: unknown }])[0].data).toBe('#EXTM3U');
  });

  it('honours rangeStart/rangeEnd as [start, end) slices and clamps the end', async () => {
    const seg = Uint8Array.from({ length: 10 }, (_, i) => i);
    const Loader = createVirtualLoaderClass(makeVfs({ 's.m4s': seg }));

    const a = await run(Loader, ctx('s.m4s', { rangeStart: 2, rangeEnd: 6 }));
    expect(new Uint8Array((a.spies.onSuccess.mock.calls[0] as [{ data: ArrayBuffer }])[0].data)).toEqual(
      Uint8Array.of(2, 3, 4, 5),
    );
    const stats = a.spies.onSuccess.mock.calls[0]![1] as LoaderStats;
    expect(stats.loaded).toBe(4);

    const b = await run(Loader, ctx('s.m4s', { rangeStart: 8, rangeEnd: 99 }));
    expect(new Uint8Array((b.spies.onSuccess.mock.calls[0] as [{ data: ArrayBuffer }])[0].data)).toEqual(
      Uint8Array.of(8, 9),
    );

    const c = await run(Loader, ctx('s.m4s', { rangeStart: 4 }));
    expect((c.spies.onSuccess.mock.calls[0] as [{ data: ArrayBuffer }])[0].data.byteLength).toBe(6);
  });

  it('treats the hls.js default context { rangeStart: 0, rangeEnd: 0 } as "no byte range"', async () => {
    // hls.js sets these defaults on every fragment; its own loaders send no Range header for them.
    const seg = Uint8Array.from({ length: 10 }, (_, i) => i);
    const Loader = createVirtualLoaderClass(makeVfs({ 's.m4s': seg }));
    const { spies } = await run(Loader, ctx('s.m4s', { rangeStart: 0, rangeEnd: 0 }));
    expect(spies.onError).not.toHaveBeenCalled();
    expect(new Uint8Array((spies.onSuccess.mock.calls[0] as [{ data: ArrayBuffer }])[0].data)).toEqual(seg);
  });
  it('reports an unsatisfiable range locally with code 416', async () => {
    const Loader = createVirtualLoaderClass(makeVfs({ 's.m4s': new Uint8Array(4) }));
    const { spies } = await run(Loader, ctx('s.m4s', { rangeStart: 4, rangeEnd: 8 }));
    expect(spies.onSuccess).not.toHaveBeenCalled();
    const [err] = spies.onError.mock.calls[0] as [{ code: number; text: string }];
    expect(err.code).toBe(416);
    expect(err.text).toContain('s.m4s');
  });
});

describe('VirtualLoader: absent URIs (Requirement 19.2, invariant 4)', () => {
  it('fails locally naming the normalized URI and makes zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network must not be used'));
    const xhr = vi.fn();
    vi.stubGlobal('XMLHttpRequest', xhr);
    const beacon = vi.fn();
    vi.stubGlobal('navigator', { ...globalThis.navigator, sendBeacon: beacon });

    const onRequest = vi.fn();
    const onMissing = vi.fn();
    const Loader = createVirtualLoaderClass(makeVfs({ 'present.m4s': 'x' }), { onRequest, onMissing });
    const { spies, loader } = await run(
      Loader,
      ctx('https://cdn.example.com/a/b/gone.m4s?token=SECRET', { responseType: 'arraybuffer' }),
    );

    expect(spies.onSuccess).not.toHaveBeenCalled();
    expect(spies.onError).toHaveBeenCalledTimes(1);
    const [err, context, details, stats] = spies.onError.mock.calls[0] as [
      { code: number; text: string },
      LoaderContext,
      unknown,
      LoaderStats,
    ];
    expect(err).toEqual({ code: 404, text: 'missing URI: a/b/gone.m4s' });
    expect(err.text).not.toContain('cdn.example.com');
    expect(err.text).not.toContain('SECRET');
    expect(context.url).toBe('https://cdn.example.com/a/b/gone.m4s?token=SECRET');
    expect(details).toBeNull();
    expect(stats).toBe(loader.stats);
    expect(onRequest).toHaveBeenCalledWith('a/b/gone.m4s');
    expect(onMissing).toHaveBeenCalledWith('a/b/gone.m4s', 'missing URI: a/b/gone.m4s');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhr).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
  });

  it('fails unsupported schemes locally without echoing the raw URI', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const Loader = createVirtualLoaderClass(makeVfs({}));
    const { spies } = await run(Loader, ctx('ftp://secret.example.com/a.m4s'));
    const [err] = spies.onError.mock.calls[0] as [{ code: number; text: string }];
    expect(err.code).toBe(404);
    expect(err.text).toMatch(/^missing URI: /);
    expect(err.text).toContain('ftp');
    expect(err.text).not.toContain('secret.example.com');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('clamps `..` escapes to the root before lookup', async () => {
    const Loader = createVirtualLoaderClass(makeVfs({ 'etc/passwd': 'inside' }));
    const { spies } = await run(Loader, ctx('../../../etc/passwd', { responseType: 'text' }));
    expect((spies.onSuccess.mock.calls[0] as [{ data: string }])[0].data).toBe('inside');
    const miss = await run(Loader, ctx('../../../nope', { responseType: 'text' }));
    expect((miss.spies.onError.mock.calls[0] as [{ text: string }])[0].text).toBe('missing URI: nope');
  });

  it('does not retry on its own: one load produces exactly one terminal callback', async () => {
    const onMissing = vi.fn();
    const Loader = createVirtualLoaderClass(makeVfs({}), { onMissing });
    const { spies } = await run(Loader, ctx('x.m4s'));
    await new Promise((r) => setTimeout(r, 5));
    expect(spies.onError).toHaveBeenCalledTimes(1);
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it('a throwing hook cannot change the loader outcome', async () => {
    const hooks: VirtualLoaderHooks = {
      onRequest: () => {
        throw new Error('boom');
      },
      onMissing: () => {
        throw new Error('boom');
      },
    };
    const { spies } = await run(createVirtualLoaderClass(makeVfs({}), hooks), ctx('x.m4s'));
    expect(spies.onError).toHaveBeenCalledTimes(1);
  });
});

describe('VirtualLoader: per-player isolation (Requirement 20.3)', () => {
  it('two loader classes read only their own map, hooks and stats', async () => {
    const hooksA = { onLoaded: vi.fn(), onMissing: vi.fn() };
    const hooksB = { onLoaded: vi.fn(), onMissing: vi.fn() };
    const A = createVirtualLoaderClass(makeVfs({ 'only-a.m4s': 'A' }), hooksA);
    const B = createVirtualLoaderClass(makeVfs({ 'only-b.m4s': 'B' }), hooksB);
    expect(A).not.toBe(B);

    const aHit = await run(A, ctx('only-a.m4s'));
    const aMiss = await run(A, ctx('only-b.m4s'));
    const bHit = await run(B, ctx('only-b.m4s'));
    const bMiss = await run(B, ctx('only-a.m4s'));

    expect(aHit.spies.onSuccess).toHaveBeenCalledTimes(1);
    expect(bHit.spies.onSuccess).toHaveBeenCalledTimes(1);
    expect((aMiss.spies.onError.mock.calls[0] as [{ text: string }])[0].text).toBe('missing URI: only-b.m4s');
    expect((bMiss.spies.onError.mock.calls[0] as [{ text: string }])[0].text).toBe('missing URI: only-a.m4s');
    expect(hooksA.onLoaded).toHaveBeenCalledTimes(1);
    expect(hooksB.onLoaded).toHaveBeenCalledTimes(1);
    expect(hooksA.onMissing).toHaveBeenCalledTimes(1);
    expect(hooksB.onMissing).toHaveBeenCalledTimes(1);
    expect(aHit.loader.stats).not.toBe(bHit.loader.stats);
  });

  it('instances of one class have independent stats, and map edits are seen live', async () => {
    const vfs = makeVfs({});
    const Loader = createVirtualLoaderClass(vfs);
    const first = await run(Loader, ctx('late.m4s'));
    expect(first.spies.onError).toHaveBeenCalledTimes(1);
    vfs.set('late.m4s', enc.encode('now here'));
    const second = await run(Loader, ctx('late.m4s', { responseType: 'text' }));
    expect((second.spies.onSuccess.mock.calls[0] as [{ data: string }])[0].data).toBe('now here');
    expect(first.loader.stats).not.toBe(second.loader.stats);
  });
});

describe('VirtualLoader: abort semantics', () => {
  it('abort() before delivery cancels the result, sets stats.aborted and fires only onAbort', async () => {
    const hooks = { onLoaded: vi.fn(), onMissing: vi.fn() };
    const Loader = createVirtualLoaderClass(makeVfs({ 'a.m4s': 'x' }), hooks);
    const { cb, spies } = makeCallbacks();
    const loader = new Loader();
    loader.load(ctx('a.m4s'), CONFIG, cb);
    loader.abort();
    expect(loader.stats.aborted).toBe(true);
    expect(spies.onAbort).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 5));
    expect(spies.onSuccess).not.toHaveBeenCalled();
    expect(spies.onError).not.toHaveBeenCalled();
    expect(hooks.onLoaded).not.toHaveBeenCalled();
  });

  it('abort() of a missing-URI request does not produce an error callback', async () => {
    const hooks = { onMissing: vi.fn() };
    const Loader = createVirtualLoaderClass(makeVfs({}), hooks);
    const { cb, spies } = makeCallbacks();
    const loader = new Loader();
    loader.load(ctx('gone.m4s'), CONFIG, cb);
    loader.abort();
    await new Promise((r) => setTimeout(r, 5));
    expect(spies.onError).not.toHaveBeenCalled();
    expect(hooks.onMissing).not.toHaveBeenCalled();
  });

  it('abort() after delivery is a no-op and destroy() is silent', async () => {
    const Loader = createVirtualLoaderClass(makeVfs({ 'a.m4s': 'x' }));
    const done = await run(Loader, ctx('a.m4s'));
    done.loader.abort();
    expect(done.spies.onAbort).not.toHaveBeenCalled();
    expect(done.loader.stats.aborted).toBe(false);

    const { cb, spies } = makeCallbacks();
    const loader = new Loader();
    loader.load(ctx('a.m4s'), CONFIG, cb);
    loader.destroy();
    await new Promise((r) => setTimeout(r, 5));
    expect(spies.onAbort).not.toHaveBeenCalled();
    expect(spies.onSuccess).not.toHaveBeenCalled();
    expect(loader.context).toBeNull();
  });

  it('delivery is asynchronous, never inside load()', () => {
    const Loader = createVirtualLoaderClass(makeVfs({ 'a.m4s': 'x' }));
    const { cb, spies } = makeCallbacks();
    new Loader().load(ctx('a.m4s'), CONFIG, cb);
    expect(spies.onSuccess).not.toHaveBeenCalled();
  });
});

describe('Virtual_Loader contract', () => {
  it('is assignable to `config.loader` for both pinned hls.js versions', () => {
    const Loader = createVirtualLoaderClass(makeVfs({}));
    const c174: Partial<Hls174Config> = { loader: Loader };
    const c1613: Partial<Hls1613Config> = { loader: Loader };
    expect(c174.loader).toBe(Loader);
    expect(c1613.loader).toBe(Loader);
  });

  it('contains no network API (static check, comments stripped)', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const forbidden = /\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|importScripts|Image)\b/;
    expect(strip(loaderSource)).not.toMatch(forbidden);
    expect(strip(pathsSource)).not.toMatch(forbidden);
  });
});

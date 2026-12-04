import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { isTypedError } from '../src/errors.js';
import {
  decodeLauncherSegments,
  generateLauncher,
  type LauncherInput,
} from '../src/launcher.js';

const RECIPE = JSON.stringify({ schemaVersion: 1, donorId: 'donor-video-2s', segments: [1, 2] });

function sampleInput(overrides: Partial<LauncherInput> = {}): LauncherInput {
  const initBytes = Uint8Array.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]);
  const s1 = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 0xff);
  return {
    recipe: RECIPE,
    playlists: {
      'patched/index.m3u8': '#EXTM3U\n#EXT-X-DISCONTINUITY\ns1.m4s\n',
      'broken/index.m3u8': '#EXTM3U\n#EXTINF:2.0,\ns1.m4s\n',
    },
    segments: { 'broken/s1.m4s': s1, 'broken/init.mp4': initBytes, 'patched/s1.m4s': s1 },
    ...overrides,
  };
}

function html(input: LauncherInput): string {
  const out = generateLauncher(input);
  if (typeof out !== 'string') throw new Error(`unexpected error: ${out.message}`);
  return out;
}

function scriptBodies(text: string): string[] {
  return [...text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] as string);
}

describe('generateLauncher / decodeLauncherSegments', () => {
  it('round-trips segment bytes exactly, including empty and binary payloads', () => {
    const input = sampleInput({
      segments: {
        'a/empty.bin': new Uint8Array(0),
        'a/all.bin': Uint8Array.from({ length: 256 }, (_, i) => i),
        'a/one.bin': Uint8Array.of(255),
      },
    });
    const decoded = decodeLauncherSegments(html(input));
    expect(isTypedError(decoded)).toBe(false);
    expect(decoded).toEqual(input.segments);
  });

  it('is deterministic and independent of key insertion order', () => {
    const a = sampleInput();
    const b = sampleInput({
      playlists: Object.fromEntries(Object.entries(a.playlists).reverse()),
      segments: Object.fromEntries(Object.entries(a.segments).reverse()),
    });
    expect(html(a)).toBe(html(a));
    expect(html(b)).toBe(html(a));
    expect(html(a)).not.toContain('\r');
  });

  it('emits runtime script tags only when runtimeKeys is supplied, sorted and relative', () => {
    const withRuntime = html(sampleInput({ runtimeKeys: ['hls.min.js', 'hls-v16.min.js'] }));
    const srcs = [...withRuntime.matchAll(/<script src="([^"]*)">/g)].map((m) => m[1]);
    expect(srcs).toEqual(['runtime/hls-v16.min.js', 'runtime/hls.min.js']);
    expect(withRuntime).not.toContain('player runtime not bundled');
    // runtime scripts come after the data script and before the boot script
    expect(withRuntime.indexOf('__GHOST_PACK__ = ')).toBeLessThan(withRuntime.indexOf('<script src='));
    expect(withRuntime.indexOf('<script src=')).toBeLessThan(withRuntime.indexOf('(function ()'));

    const without = html(sampleInput());
    expect(without).not.toContain('<script src');
    expect(without).toContain('player runtime not bundled');
  });

  it('rejects runtime keys that are absolute, scheme-qualified, or contain ".."', () => {
    for (const bad of ['/abs.js', '../x.js', 'a/../x.js', 'https://cdn/x.js', 'file:x.js', '', 'a//b.js', 'a\\b.js']) {
      const out = generateLauncher(sampleInput({ runtimeKeys: [bad] }));
      expect(out, bad).toMatchObject({ kind: 'LauncherInputError', field: 'runtimeKeys', key: bad });
    }
  });

  it('attribute-escapes runtime keys', () => {
    const out = html(sampleInput({ runtimeKeys: ['a"b<c>&d.js'] }));
    expect(out).toContain('<script src="runtime/a&quot;b&lt;c&gt;&amp;d.js"></script>');
  });

  it('rejects invalid recipe JSON and unsafe segment paths', () => {
    expect(generateLauncher(sampleInput({ recipe: '{nope' }))).toMatchObject({ field: 'recipe' });
    expect(generateLauncher(sampleInput({ recipe: '[]' }))).toMatchObject({ field: 'recipe' });
    expect(
      generateLauncher(sampleInput({ segments: { '../x.m4s': new Uint8Array(1) } })),
    ).toMatchObject({ field: 'segments' });
  });

  it('neutralizes </script> and HTML-significant characters in playlist text', () => {
    const evil = '#EXTM3U\n</script><script>alert(1)</script><!-- & \u2028 \u2029\n';
    const out = html(sampleInput({ playlists: { 'broken/index.m3u8': evil } }));
    // exactly the three scripts we emit: data and boot (no runtime)
    expect(scriptBodies(out)).toHaveLength(2);
    expect(out.match(/<\/script>/g)).toHaveLength(2);
    expect(out).not.toContain('alert(1)</script>');
    expect(out).not.toContain('\u2028');
    expect(out).not.toContain('\u2029');

    const sandbox: { window: Record<string, unknown> } = { window: {} };
    vm.runInNewContext(scriptBodies(out)[0] as string, sandbox);
    const pack = sandbox.window['__GHOST_PACK__'] as { playlists: Record<string, string> };
    expect(pack.playlists['broken/index.m3u8']).toBe(evil);
  });

  it('defines window.__GHOST_PACK__ with the expected shape when the data script runs', () => {
    const input = sampleInput();
    const sandbox: { window: Record<string, unknown> } = { window: {} };
    vm.runInNewContext(scriptBodies(html(input))[0] as string, sandbox);
    const pack = sandbox.window['__GHOST_PACK__'] as {
      recipe: unknown;
      playlists: Record<string, string>;
      segments: Record<string, string>;
    };
    expect(pack.recipe).toEqual(JSON.parse(RECIPE));
    expect(pack.playlists).toEqual(input.playlists);
    expect(Object.keys(pack.segments)).toEqual(['broken/init.mp4', 'broken/s1.m4s', 'patched/s1.m4s']);
    expect(Object.keys(pack.playlists)).toEqual(['broken/index.m3u8', 'patched/index.m3u8']);
  });

  it('contains none of the forbidden constructs (static shape)', () => {
    for (const out of [html(sampleInput()), html(sampleInput({ runtimeKeys: ['hls.min.js'] }))]) {
      expect(out).not.toMatch(/type\s*=\s*["']?module/i);
      expect(out).not.toMatch(/\bimport\b/);
      expect(out).not.toMatch(/fetch\s*\(/);
      expect(out).not.toMatch(/XMLHttpRequest/);
      expect(out).not.toMatch(/(?:https?|file):/i);
      expect(out).not.toMatch(/<script[^>]*\bsrc=["'](?!runtime\/)/);
    }
  });

  it('returns typed decode errors for malformed launchers', () => {
    expect(decodeLauncherSegments('<html></html>')).toMatchObject({ kind: 'LauncherDecodeError' });
    const good = html(sampleInput());
    expect(decodeLauncherSegments(good + good)).toMatchObject({ kind: 'LauncherDecodeError' });
    const corrupt = good.replace(/("broken\/init\.mp4":")[^"]*"/, '$1!!!!"');
    expect(decodeLauncherSegments(corrupt)).toMatchObject({
      kind: 'LauncherDecodeError',
      key: 'broken/init.mp4',
    });
  });
});

describe('launcher boot script (executed in a DOM-less sandbox)', () => {
  interface Callbacks {
    onSuccess: (r: { url: string; data: unknown }, s: unknown, c: unknown, n: unknown) => void;
    onError: (e: { code: number; text: string }, c: unknown, n: unknown, s: unknown) => void;
  }
  type LoaderCtor = new (config: unknown) => {
    load(ctx: Record<string, unknown>, cfg: unknown, cb: Callbacks): void;
  };

  function boot(input: LauncherInput, withHls: boolean) {
    const out = html(input);
    const [dataScript, bootScript] = scriptBodies(out) as [string, string];
    const elements: Record<string, { textContent: string; children: unknown[] }> = {};
    const el = () => ({
      textContent: '',
      children: [] as unknown[],
      appendChild(c: unknown) {
        this.children.push(c);
      },
      addEventListener() {},
      play: () => undefined,
    });
    const instances: Array<{ config: { loader: LoaderCtor }; source?: string }> = [];
    class FakeHls {
      static version = 'fake';
      static Events = { ERROR: 'e', MANIFEST_PARSED: 'm' };
      static isSupported() {
        return true;
      }
      config: { loader: LoaderCtor };
      source?: string;
      constructor(config: { loader: LoaderCtor }) {
        this.config = config;
        instances.push(this);
      }
      on() {}
      loadSource(s: string) {
        this.source = s;
      }
      attachMedia() {}
      destroy() {}
    }
    const sandbox: Record<string, unknown> = {
      atob: (s: string) => Buffer.from(s, 'base64').toString('latin1'),
      Uint8Array,
      TextEncoder,
      TextDecoder,
      Object,
      performance,
      setTimeout,
      clearTimeout,
      document: {
        getElementById(id: string) {
          if (id === 'gs-diagnostic') return out.includes('id="gs-diagnostic"') ? el() : null;
          return (elements[id] ??= el());
        },
        createElement: el,
      },
    };
    sandbox['window'] = sandbox;
    if (withHls) sandbox['Hls'] = FakeHls;
    if (withHls) (sandbox['window'] as Record<string, unknown>)['Hls'] = FakeHls;
    vm.runInNewContext(dataScript, sandbox);
    vm.runInNewContext(bootScript, sandbox);
    return { elements, instances };
  }

  function load(Loader: LoaderCtor, url: string): Promise<{ ok?: { data: unknown }; err?: { code: number; text: string } }> {
    return new Promise((resolve) => {
      new Loader({}).load({ url, responseType: 'arraybuffer' }, {}, {
        onSuccess: (r) => resolve({ ok: r }),
        onError: (e) => resolve({ err: e }),
      });
    });
  }

  it('serves playlists and segments from memory and fails missing URIs locally', async () => {
    const input = sampleInput({ runtimeKeys: ['hls.min.js'] });
    const { instances } = boot(input, true);
    expect(instances).toHaveLength(1);
    expect(instances[0]?.source).toBe('broken/index.m3u8');
    const Loader = instances[0]?.config.loader as LoaderCtor;

    const seg = await load(Loader, 'https://cdn.example.test/x/broken/s1.m4s?token=1');
    expect(Array.from(new Uint8Array(seg.ok?.data as ArrayBuffer))).toEqual(
      Array.from(input.segments['broken/s1.m4s'] as Uint8Array),
    );

    const missing = await load(Loader, 'broken/nope.m4s');
    expect(missing.err).toEqual({ code: 404, text: 'missing URI: broken/nope.m4s' });
  });

  it('shows the local diagnostic and boots no player without a runtime', () => {
    const { elements, instances } = boot(sampleInput(), false);
    expect(instances).toHaveLength(0);
    expect(elements['gs-status']?.textContent).toMatch(/Playback disabled/);
  });
});

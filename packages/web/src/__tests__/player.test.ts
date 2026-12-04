import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PINNED_RUNTIMES,
  createPinnedRuntime,
  createPlayerSession,
  loadRuntime,
  requestSeek,
  switchRuntime,
  type PinnedHlsClass,
  type PinnedRuntime,
  type PlayerSession,
  type RuntimeVersion,
} from '../player';
import { TelemetryCollector } from '../telemetry';
import type { VirtualFS } from '../virtual-fs';

// ---------------------------------------------------------------------------------------------
// Fakes: a minimal `Hls` class (happy-dom has no MSE) that logs construction and destruction.

const EVENTS = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError', FRAG_LOADED: 'hlsFragLoaded' };

interface FakeHlsInstance {
  readonly config: Record<string, unknown>;
  destroyed: boolean;
  readonly loaded: string[];
  readonly attached: unknown[];
  emit(event: string, data?: unknown): void;
  handlerCount(): number;
}

function makeFakeHlsClass(version: string, log: string[], supported = true) {
  const instances: FakeHlsInstance[] = [];
  class FakeHls implements FakeHlsInstance {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => supported;
    readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
    destroyed = false;
    readonly loaded: string[] = [];
    readonly attached: unknown[] = [];
    constructor(readonly config: Record<string, unknown>) {
      log.push(`create:${version}`);
      instances.push(this);
    }
    on(event: string, handler: (event: string, data: unknown) => void): void {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(handler);
    }
    off(event: string, handler: (event: string, data: unknown) => void): void {
      this.handlers.get(event)?.delete(handler);
    }
    emit(event: string, data: unknown = {}): void {
      for (const h of [...(this.handlers.get(event) ?? [])]) h(event, data);
    }
    handlerCount(): number {
      let n = 0;
      for (const set of this.handlers.values()) n += set.size;
      return n;
    }
    loadSource(url: string): void {
      this.loaded.push(url);
    }
    attachMedia(media: unknown): void {
      this.attached.push(media);
    }
    destroy(): void {
      log.push(`destroy:${version}`);
      this.destroyed = true;
      this.handlers.clear();
    }
  }
  return { HlsClass: FakeHls as unknown as PinnedHlsClass, instances };
}

function fakeRuntime(version: RuntimeVersion, log: string[] = [], supported = true) {
  const { HlsClass, instances } = makeFakeHlsClass(version, log, supported);
  const result = createPinnedRuntime(version, HlsClass);
  if (!result.ok) throw new Error('fake runtime must match its own version');
  return { runtime: result.value as PinnedRuntime, instances };
}

function newCollector(): TelemetryCollector {
  let t = 0;
  return new TelemetryCollector({ now: () => (t += 1) });
}

const enc = new TextEncoder();
function vfsWith(path: string): VirtualFS {
  return new Map([[path, enc.encode('#EXTM3U\n')]]);
}

/** Spies on the element's `currentTime` setter. Returns the spy. */
function spyCurrentTimeWrites(video: HTMLVideoElement) {
  const setter = vi.fn();
  Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 0, set: setter });
  return setter;
}

const live: PlayerSession[] = [];
function open(options: Parameters<typeof createPlayerSession>[0]): PlayerSession {
  const result = createPlayerSession(options);
  if (!result.ok) throw new Error(`createPlayerSession failed: ${result.error.kind}`);
  live.push(result.value);
  return result.value;
}
afterEach(() => {
  for (const session of live.splice(0)) session.destroy();
});

// ---------------------------------------------------------------------------------------------

describe('pinned runtimes (Requirements 20.1, 20.2)', () => {
  it.each(['1.6.13', '1.7.4'] as const)('loads the real hls.js %s build and verifies Hls.version', async (version) => {
    const result = await loadRuntime(version);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.version).toBe(version);
    expect(result.value.Hls.version).toBe(version);
    expect(typeof result.value.Events.MANIFEST_PARSED).toBe('string');
  });

  it('keeps the two classes distinct so both runtimes can coexist', async () => {
    const a = await loadRuntime('1.6.13');
    const b = await loadRuntime('1.7.4');
    if (!a.ok || !b.ok) throw new Error('both runtimes must load');
    expect(a.value.Hls).not.toBe(b.value.Hls);
    expect(Object.keys(PINNED_RUNTIMES).sort()).toEqual(['1.6.13', '1.7.4']);
  });

  it('constructs a real Hls instance from each runtime (smoke) and gives a new one per call', async () => {
    for (const version of ['1.6.13', '1.7.4'] as const) {
      const result = await loadRuntime(version);
      if (!result.ok) throw new Error('runtime must load');
      const one = result.value.createHls({});
      const two = result.value.createHls({});
      expect(one).not.toBe(two);
      one.destroy();
      two.destroy();
    }
  });

  it('returns a typed runtime-version-mismatch error and builds nothing on a mismatch', () => {
    const { HlsClass, instances } = makeFakeHlsClass('1.6.13', []);
    const result = createPinnedRuntime('1.7.4', HlsClass);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ kind: 'runtime-version-mismatch', expected: '1.7.4', actual: '1.6.13' });
    expect(result.error.kind === 'runtime-version-mismatch' && result.error.message).toContain('1.6.13');
    expect(instances).toHaveLength(0);
  });

  it('createPlayerSession re-verifies a hand-built runtime and refuses a mismatch', () => {
    const { runtime, instances } = fakeRuntime('1.7.4');
    const lying: PinnedRuntime = { ...runtime, version: '1.6.13' };
    const result = createPlayerSession({
      runtime: lying,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector: newCollector(),
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.kind).toBe('runtime-version-mismatch');
    expect(instances).toHaveLength(0);
  });

  it('reports an unknown version as runtime-load-failed instead of throwing', async () => {
    const result = await loadRuntime('9.9.9' as RuntimeVersion);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.kind).toBe('runtime-load-failed');
  });
});

describe('independent player sessions (Requirements 20.3, 20.4, 20.6)', () => {
  function pair() {
    const collector = newCollector();
    const leftRuntime = fakeRuntime('1.6.13');
    const rightRuntime = fakeRuntime('1.7.4');
    const left = open({
      runtime: leftRuntime.runtime,
      vfs: vfsWith('index.m3u8'),
      playlistUrl: 'vfs://left/index.m3u8',
      playerId: 'left',
      collector,
    });
    const right = open({
      runtime: rightRuntime.runtime,
      vfs: vfsWith('only-right.m3u8'),
      playlistUrl: 'vfs://right/only-right.m3u8',
      playerId: 'right',
      collector,
    });
    return { collector, left, right, leftHls: leftRuntime.instances[0]!, rightHls: rightRuntime.instances[0]! };
  }

  it('gives each session its own Hls, media element, and loader class', () => {
    const { left, right } = pair();
    expect(left.hls).not.toBe(right.hls);
    expect(left.video).not.toBe(right.video);
    expect(left.loaderClass).not.toBe(right.loaderClass);
    expect(left.video.muted).toBe(true);
    expect(left.video.playsInline).toBe(true);
  });

  it('serves each loader only from its own vfs', async () => {
    const { left, right } = pair();
    const outcome = (session: PlayerSession, url: string) =>
      new Promise<string>((resolve) => {
        const loader = new session.loaderClass();
        const context = { url, responseType: 'text' } as Parameters<typeof loader.load>[0];
        loader.load(context, {} as Parameters<typeof loader.load>[1], {
          onSuccess: () => resolve('ok'),
          onError: (error) => resolve(`error:${error.text}`),
          onTimeout: () => resolve('timeout'),
        });
      });
    expect(await outcome(left, 'vfs://left/index.m3u8')).toBe('ok');
    expect(await outcome(right, 'vfs://right/only-right.m3u8')).toBe('ok');
    // The set label after `vfs://` is ignored; only the path is looked up, in the session's own map.
    expect(await outcome(right, 'vfs://right/index.m3u8')).toBe('error:missing URI: index.m3u8');
    expect(await outcome(left, 'https://cdn.example.test/only-right.m3u8')).toBe('error:missing URI: only-right.m3u8');
  });

  it('wires only the Virtual_Loader: loader overrides win over caller config', () => {
    const collector = newCollector();
    const { runtime, instances } = fakeRuntime('1.7.4');
    const session = open({
      runtime,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector,
      hlsConfig: { maxBufferLength: 7, loader: class {} as never, fLoader: class {} as never, pLoader: class {} as never },
    });
    const config = instances[0]!.config;
    expect(config['loader']).toBe(session.loaderClass);
    expect(config['fLoader']).toBeUndefined();
    expect(config['pLoader']).toBeUndefined();
    expect(config['maxBufferLength']).toBe(7);
  });

  it('start() attaches its own element, loads its own playlist, and plays without seeking', () => {
    const { left, right, leftHls, rightHls } = pair();
    const leftSeek = spyCurrentTimeWrites(left.video);
    const rightSeek = spyCurrentTimeWrites(right.video);
    const leftPlay = vi.spyOn(left.video, 'play').mockResolvedValue(undefined);
    const rightPlay = vi.spyOn(right.video, 'play').mockResolvedValue(undefined);

    expect(left.start().ok).toBe(true);
    expect(leftHls.loaded).toEqual(['vfs://left/index.m3u8']);
    expect(leftHls.attached).toEqual([left.video]);
    expect(rightHls.loaded).toEqual([]);

    leftHls.emit(EVENTS.MANIFEST_PARSED);
    expect(leftPlay).toHaveBeenCalledTimes(1);
    expect(rightPlay).not.toHaveBeenCalled();

    expect(right.start().ok).toBe(true);
    rightHls.emit(EVENTS.MANIFEST_PARSED);
    expect(rightPlay).toHaveBeenCalledTimes(1);

    // Nothing moved either playhead, including when one player raised an error.
    leftHls.emit(EVENTS.ERROR, { type: 'mediaError', details: 'bufferStalledError', fatal: false });
    expect(leftSeek).not.toHaveBeenCalled();
    expect(rightSeek).not.toHaveBeenCalled();
  });

  it('refuses to start twice and reports missing MSE as a typed error', () => {
    const { runtime } = fakeRuntime('1.7.4');
    const session = open({
      runtime,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector: newCollector(),
    });
    expect(session.start().ok).toBe(true);
    const again = session.start();
    expect(!again.ok && again.error.kind).toBe('player-not-startable');

    const unsupported = fakeRuntime('1.7.4', [], false);
    const noMse = open({
      runtime: unsupported.runtime,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'right',
      collector: newCollector(),
    });
    const result = noMse.start();
    expect(!result.ok && result.error.kind).toBe('media-source-unsupported');
    expect(unsupported.instances[0]!.loaded).toEqual([]);
  });

  it('stamps every record with the session runtime version and its own playerId (Requirement 20.6)', () => {
    const { collector, leftHls, rightHls } = pair();
    leftHls.emit(EVENTS.FRAG_LOADED, { frag: { sn: 1, level: 0 } });
    rightHls.emit(EVENTS.FRAG_LOADED, { frag: { sn: 1, level: 0 } });
    expect(collector.recordsFor('left').every((r) => r.runtimeVersion === '1.6.13' && r.playerId === 'left')).toBe(true);
    expect(collector.recordsFor('right').every((r) => r.runtimeVersion === '1.7.4' && r.playerId === 'right')).toBe(true);
    expect(collector.recordsFor('left').some((r) => r.kind === 'hls-event')).toBe(true);
  });

  it('rejects a duplicate playerId on one collector and a shared media element', () => {
    const collector = newCollector();
    const { runtime } = fakeRuntime('1.7.4');
    const first = open({ runtime, vfs: new Map(), playlistUrl: 'vfs://x/a.m3u8', playerId: 'left', collector });
    const dup = createPlayerSession({ runtime, vfs: new Map(), playlistUrl: 'vfs://x/a.m3u8', playerId: 'left', collector });
    expect(!dup.ok && dup.error.kind).toBe('player-id-in-use');

    const shared = createPlayerSession({
      runtime,
      vfs: new Map(),
      playlistUrl: 'vfs://x/a.m3u8',
      playerId: 'right',
      collector,
      videoElement: first.video,
    });
    expect(!shared.ok && shared.error.kind).toBe('video-element-in-use');
  });
});

describe('destroy (Requirement 20.5)', () => {
  it('destroys Hls, detaches telemetry, clears only its own records, and removes the element', () => {
    const collector = newCollector();
    const leftRuntime = fakeRuntime('1.7.4');
    const rightRuntime = fakeRuntime('1.7.4');
    const base = { vfs: new Map() as VirtualFS, playlistUrl: 'vfs://x/index.m3u8', collector };
    const left = open({ ...base, runtime: leftRuntime.runtime, playerId: 'left' });
    const right = open({ ...base, runtime: rightRuntime.runtime, playerId: 'right' });
    document.body.append(left.video, right.video);
    leftRuntime.instances[0]!.emit(EVENTS.FRAG_LOADED, { frag: { sn: 1 } });
    rightRuntime.instances[0]!.emit(EVENTS.FRAG_LOADED, { frag: { sn: 1 } });
    expect(collector.recordsFor('left').length).toBeGreaterThan(0);

    left.destroy();
    left.destroy(); // idempotent

    expect(left.state).toBe('destroyed');
    expect(leftRuntime.instances[0]!.destroyed).toBe(true);
    expect(collector.recordsFor('left')).toHaveLength(0);
    expect(collector.records.some((r) => r.playerId === 'left')).toBe(false);
    expect(left.video.isConnected).toBe(false);
    // The other player is untouched.
    expect(rightRuntime.instances[0]!.destroyed).toBe(false);
    expect(collector.recordsFor('right').length).toBeGreaterThan(0);
    expect(right.video.isConnected).toBe(true);

    // The id and the element can be reused once destroyed.
    const again = createPlayerSession({ ...base, runtime: leftRuntime.runtime, playerId: 'left', videoElement: left.video });
    expect(again.ok).toBe(true);
    if (again.ok) live.push(again.value);
  });
});

describe('runtime switch (Requirement 20.5)', () => {
  it('destroys the old Hls and clears its buffers BEFORE the next one is created', async () => {
    const log: string[] = [];
    const collector = newCollector();
    collector.subscribe((event) => {
      if (event.type === 'cleared') log.push('cleared');
    });
    const old = fakeRuntime('1.6.13', log);
    const next = fakeRuntime('1.7.4', log);
    const previous = open({
      runtime: old.runtime,
      vfs: vfsWith('index.m3u8'),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector,
    });
    old.instances[0]!.emit(EVENTS.FRAG_LOADED, { frag: { sn: 1 } });
    const before = collector.recordsFor('left');
    expect(before.length).toBeGreaterThan(0);
    const lastSeqBefore = Math.max(...before.map((r) => r.seq));
    log.length = 0;

    const result = await switchRuntime(previous, '1.7.4', {
      loadRuntime: async () => ({ ok: true, value: next.runtime }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    live.push(result.value);

    expect(log).toEqual(['destroy:1.6.13', 'cleared', 'create:1.7.4']);
    expect(previous.state).toBe('destroyed');
    // Nothing recorded under the old runtime survives; what remains was written by the new session.
    expect(collector.recordsFor('left').every((r) => r.seq > lastSeqBefore && r.runtimeVersion === '1.7.4')).toBe(true);
    expect(result.value.runtimeVersion).toBe('1.7.4');
    expect(result.value.state).toBe('created');
    expect(result.value.hls).not.toBe(previous.hls);
    expect(result.value.video).not.toBe(previous.video);
    expect(result.value.loaderClass).not.toBe(previous.loaderClass);
    expect(result.value.vfs).toBe(previous.vfs);
    expect(result.value.playlistUrl).toBe(previous.playlistUrl);

    // New records carry only the new runtime version.
    next.instances[0]!.emit(EVENTS.FRAG_LOADED, { frag: { sn: 1 } });
    expect(collector.recordsFor('left').every((r) => r.runtimeVersion === '1.7.4')).toBe(true);
  });

  it('leaves the previous session untouched when the next runtime fails to load', async () => {
    const collector = newCollector();
    const old = fakeRuntime('1.6.13');
    const previous = open({
      runtime: old.runtime,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector,
    });
    const result = await switchRuntime(previous, '1.7.4', {
      loadRuntime: async () => ({
        ok: false,
        error: { kind: 'runtime-version-mismatch', expected: '1.7.4', actual: '1.6.13', message: 'mismatch' },
      }),
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.kind).toBe('runtime-version-mismatch');
    expect(previous.state).toBe('created');
    expect(old.instances[0]!.destroyed).toBe(false);
  });

  it('switches between the real pinned runtimes', async () => {
    const real = await loadRuntime('1.6.13');
    if (!real.ok) throw new Error('runtime must load');
    const collector = newCollector();
    const previous = open({
      runtime: real.value,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector,
    });
    const result = await switchRuntime(previous, '1.7.4');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    live.push(result.value);
    expect(result.value.runtimeVersion).toBe('1.7.4');
    expect(result.value.hls).not.toBe(previous.hls);
  });
});

describe('requestSeek stimulus (Requirement 20.4)', () => {
  it('acts on its own session only and records who requested it', () => {
    const collector = newCollector();
    const base = { vfs: new Map() as VirtualFS, playlistUrl: 'vfs://x/index.m3u8', collector };
    const left = open({ ...base, runtime: fakeRuntime('1.7.4').runtime, playerId: 'left' });
    const right = open({ ...base, runtime: fakeRuntime('1.7.4').runtime, playerId: 'right' });
    const leftWrites = spyCurrentTimeWrites(left.video);
    const rightWrites = spyCurrentTimeWrites(right.video);

    const result = requestSeek(left, 3.5, 'f4-cold-trial');
    expect(result).toEqual({ ok: true, value: 3.5 });
    expect(leftWrites).toHaveBeenCalledExactlyOnceWith(3.5);
    expect(rightWrites).not.toHaveBeenCalled();

    const stimuli = collector.recordsFor('left').filter((r) => r.kind === 'stimulus');
    expect(stimuli).toHaveLength(1);
    expect(stimuli[0]).toMatchObject({ layer: 'player', action: 'seek', requestedBy: 'f4-cold-trial', targetTime: 3.5 });
    expect(collector.recordsFor('right').filter((r) => r.kind === 'stimulus')).toHaveLength(0);
  });

  it('rejects invalid times and destroyed sessions without writing or recording', () => {
    const collector = newCollector();
    const session = open({
      runtime: fakeRuntime('1.7.4').runtime,
      vfs: new Map(),
      playlistUrl: 'vfs://x/index.m3u8',
      playerId: 'left',
      collector,
    });
    const writes = spyCurrentTimeWrites(session.video);
    expect(requestSeek(session, Number.NaN, 'x')).toMatchObject({ ok: false, error: { kind: 'invalid-seek-time' } });
    expect(requestSeek(session, -1, 'x')).toMatchObject({ ok: false, error: { kind: 'invalid-seek-time' } });
    session.destroy();
    expect(requestSeek(session, 1, 'x')).toMatchObject({ ok: false, error: { kind: 'session-destroyed' } });
    expect(writes).not.toHaveBeenCalled();
    expect(collector.recordsFor('left')).toHaveLength(0);
  });
});

describe('static isolation checks over src/player (Requirement 20.4, Invariant 2)', () => {
  const dir = join(__dirname, '..', 'player');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => {
      const raw = readFileSync(join(dir, name), 'utf8');
      // Drop block and line comments so prose cannot trip or hide a check.
      const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      return { name, code };
    });
  const WRITE = /(?:\.|\b)currentTime\s*[-+*/]?=(?!=)|\[\s*['"]currentTime['"]\s*\]\s*[-+*/]?=(?!=)/g;

  it('has the expected modules', () => {
    expect(files.map((f) => f.name)).toEqual(
      expect.arrayContaining(['seek.ts', 'session.ts', 'switch.ts', 'runtimes.ts', 'runtime-1613.ts', 'runtime-174.ts']),
    );
  });

  it('never calls fastSeek, seek(), or startLoad(position), and never writes currentTime outside requestSeek', () => {
    for (const { name, code } of files) {
      expect(code, `${name} must not use fastSeek`).not.toMatch(/fastSeek/);
      expect(code, `${name} must not call .seek(`).not.toMatch(/\.seek\s*\(/);
      expect(code, `${name} must not call .startLoad(`).not.toMatch(/\.startLoad\s*\(/);
      if (name !== 'seek.ts') {
        expect(code.match(WRITE), `${name} must not write currentTime`).toBeNull();
      }
    }
  });

  it('keeps the single currentTime write inside the requestSeek function', () => {
    const { code } = files.find((f) => f.name === 'seek.ts')!;
    const writes = [...code.matchAll(WRITE)];
    expect(writes).toHaveLength(1);
    const start = code.indexOf('export function requestSeek');
    expect(start).toBeGreaterThanOrEqual(0);
    const at = writes[0]!.index!;
    expect(at).toBeGreaterThan(start);
    expect(code.slice(start, at)).not.toMatch(/\bfunction\b[\s\S]*\bfunction\b/);
    expect(code.match(/export function/g)).toHaveLength(1);
  });

  it('registers event handlers only in session.ts, with no reference to a peer session', () => {
    for (const { name, code } of files) {
      if (name !== 'session.ts') {
        expect(code, `${name} must not register handlers`).not.toMatch(/\.(?:on|once|addEventListener)\s*\(/);
      }
    }
    const session = files.find((f) => f.name === 'session.ts')!.code;
    expect(session).not.toMatch(/\b(?:other|peer|sibling|counterpart)\w*/i);
  });

  it('has no function that takes two sessions and holds no session registry', () => {
    for (const { name, code } of files) {
      expect(code, `${name} must not take two PlayerSession parameters`).not.toMatch(
        /\([^()]*\bPlayerSession\b[^()]*\bPlayerSession\b[^()]*\)/,
      );
      expect(code, `${name} must not keep a registry of sessions`).not.toMatch(
        /(?:Map|Set|WeakMap)<[^>]*\bPlayerSession\b/,
      );
    }
  });
});

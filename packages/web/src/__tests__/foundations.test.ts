/**
 * Task 15.7: traceability suite for the web foundations.
 *
 * One `describe` per acceptance criterion (19.1, 19.2, 19.3, 20.2, 21.3, 21.4, 21.6, 22.5, 22.6).
 * Each test composes the real modules (Virtual_Loader, player sessions on the real pinned `hls.js`
 * builds, Telemetry_Collector, "reproduced" gating, Comparator) on real Core output, instead of
 * repeating the isolated unit tests in `virtual-fs`, `player`, `telemetry` and `comparator`.
 *
 * Playback itself is simulated: happy-dom has no Media Source Extensions, so the `<video>` element
 * gets a scripted `buffered` and `requestVideoFrameCallback`, and the real `hls.js` instances load
 * playlists through the Virtual_Loader without media attached.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  applyCandidatePatch,
  findBuiltInPreset,
  graftGhostStream,
  isTypedError,
  renderIssueMarkdown,
  type GhostStreamOutput,
  type TimelineRecipe,
} from '@ghost-stream/core';
import {
  GHOST_PLAYLIST_URL,
  buildInitialState,
  ghostOutputToVfs,
  type DonorTemplates,
  type InitialState,
} from '../app-data';
import {
  buildSenderExpectation,
  compare,
  measureAllStructural,
  parseSenderExpectation,
  type ParsedSenderExpectation,
} from '../comparator';
import {
  PINNED_RUNTIME_VERSIONS,
  createPinnedRuntime,
  createPlayerSession,
  loadRuntime,
  requestSeek,
  type PinnedRuntime,
  type PlayerSession,
  type RuntimeVersion,
} from '../player';
import {
  NOT_OBSERVED_LABEL,
  TelemetryCollector,
  decideReproduced,
  f1Signature,
  missingUriSignature,
  type EvidenceLayer,
  type PlayerContext,
  type TelemetryKind,
  type TelemetryRecord,
} from '../telemetry';
import { createVirtualLoaderClass, resolveAgainst, type VirtualFS, type VirtualLoaderHooks } from '../virtual-fs';

// ---------------------------------------------------------------------------------------------
// Shared fixtures

let state: InitialState;
const runtimes = {} as Record<RuntimeVersion, PinnedRuntime>;

beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built;
  for (const version of PINNED_RUNTIME_VERSIONS) {
    const loaded = await loadRuntime(version);
    if (!loaded.ok) throw new Error(`runtime ${version} failed: ${loaded.error.kind}`);
    runtimes[version] = loaded.value;
  }
});

const enc = new TextEncoder();
const dec = new TextDecoder();

function newCollector(): TelemetryCollector {
  let t = 0;
  return new TelemetryCollector({ now: () => (t += 10) });
}

function graftPreset(presetId: string): { recipe: TimelineRecipe; output: GhostStreamOutput } {
  const preset = findBuiltInPreset(presetId);
  if (preset === undefined) throw new Error(`no preset ${presetId}`);
  const recipe = preset.build();
  const template = state.donors.byId[recipe.donorId as keyof DonorTemplates['byId']];
  const output = graftGhostStream(recipe, template);
  if (isTypedError(output)) throw new Error(`graft failed: ${JSON.stringify(output)}`);
  return { recipe, output };
}

function expectationFor(
  fault: 'F1' | 'F2',
  graft: { recipe: TimelineRecipe; output: GhostStreamOutput },
): ParsedSenderExpectation {
  const parsed = parseSenderExpectation(buildSenderExpectation(fault, graft));
  if (parsed.kind !== 'ok') throw new Error(`expectation invalid: ${parsed.field} ${parsed.message}`);
  return parsed.value;
}

/** Every URI a media playlist references: segment lines and `URI="..."` attributes (EXT-X-MAP). */
function playlistUris(text: string): string[] {
  const uris: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#')) {
      const attr = /URI="([^"]+)"/.exec(line);
      if (attr) uris.push(attr[1]!);
    } else {
      uris.push(line);
    }
  }
  return uris;
}

type LoadOutcome = { ok: true; bytes: Uint8Array } | { ok: false; code: number; text: string };

/** Runs one request through a loader class and resolves on its terminal callback. */
function load(
  Loader: ReturnType<typeof createVirtualLoaderClass>,
  url: string,
  responseType: 'arraybuffer' | 'text' = 'arraybuffer',
): Promise<LoadOutcome> {
  return new Promise((resolve) => {
    const loader = new Loader();
    const context = { url, responseType } as Parameters<typeof loader.load>[0];
    loader.load(context, {} as Parameters<typeof loader.load>[1], {
      onSuccess: (response) =>
        resolve({
          ok: true,
          bytes:
            typeof response.data === 'string'
              ? enc.encode(response.data)
              : new Uint8Array(response.data as ArrayBuffer),
        }),
      onError: (error) => resolve({ ok: false, code: error.code, text: error.text }),
      onTimeout: () => resolve({ ok: false, code: 0, text: 'timeout' }),
    });
  });
}

interface NetworkGuard {
  readonly xhr: ReturnType<typeof vi.fn>;
  readonly beacon: ReturnType<typeof vi.fn>;
  total(): number;
}

let beaconRestore: (() => void) | null = null;

/** Replaces every browser network entry point with a spy for the duration of one test. */
function guardNetwork(): NetworkGuard {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network must not be used'));
  const xhr = vi.fn();
  vi.stubGlobal('XMLHttpRequest', xhr);
  const beacon = vi.fn();
  const previous = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, writable: true, value: beacon });
  beaconRestore = () => {
    if (previous) Object.defineProperty(navigator, 'sendBeacon', previous);
    else delete (navigator as unknown as Record<string, unknown>)['sendBeacon'];
  };
  return { xhr, beacon, total: () => fetchSpy.mock.calls.length + xhr.mock.calls.length + beacon.mock.calls.length };
}

/** A real happy-dom `<video>` with a scripted `buffered` and (optionally) `requestVideoFrameCallback`. */
interface VideoRig {
  readonly video: HTMLVideoElement;
  setBuffered(ranges: Array<[number, number]>): void;
  fire(type: string): void;
  present(mediaTime: number): void;
}

function videoRig(withRvfc: boolean): VideoRig {
  const video = document.createElement('video');
  let ranges: Array<[number, number]> = [];
  Object.defineProperty(video, 'buffered', {
    configurable: true,
    get: () => ({ length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] }),
  });
  type FrameCallback = (now: number, metadata: { mediaTime: number; presentationTime: number }) => void;
  let frame: FrameCallback | null = null;
  Object.defineProperty(video, 'requestVideoFrameCallback', {
    configurable: true,
    value: withRvfc
      ? (cb: FrameCallback): number => {
          frame = cb;
          return 1;
        }
      : undefined,
  });
  Object.defineProperty(video, 'cancelVideoFrameCallback', {
    configurable: true,
    value: withRvfc ? () => void (frame = null) : undefined,
  });
  let frames = 0;
  return {
    video,
    setBuffered: (next) => void (ranges = next),
    fire: (type) => void video.dispatchEvent(new Event(type)),
    present: (mediaTime) => frame?.(0, { mediaTime, presentationTime: 1000 + 16 * frames++ }),
  };
}

const live: PlayerSession[] = [];

function open(
  runtime: PinnedRuntime,
  vfs: VirtualFS,
  playlistUrl: string,
  playerId: string,
  collector: TelemetryCollector,
  extra: { video?: HTMLVideoElement; hooks?: VirtualLoaderHooks } = {},
): PlayerSession {
  const result = createPlayerSession({
    runtime,
    vfs,
    playlistUrl,
    playerId,
    collector,
    ...(extra.video ? { videoElement: extra.video } : {}),
    ...(extra.hooks ? { loaderHooks: extra.hooks } : {}),
  });
  if (!result.ok) throw new Error(`createPlayerSession failed: ${result.error.kind}`);
  live.push(result.value);
  return result.value;
}

afterEach(() => {
  for (const session of live.splice(0)) session.destroy();
  beaconRestore?.();
  beaconRestore = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const hlsEventNames = (collector: TelemetryCollector, playerId: string): string[] =>
  collector.recordsFor(playerId).flatMap((r) => (r.kind === 'hls-event' ? [r.name] : []));

// ---------------------------------------------------------------------------------------------

describe('Requirement 19.1: every playlist, init and media segment request is served from the Virtual_FS', () => {
  it('19.1 serves the whole F1 ghost stream (playlist, init, all segments) byte-for-byte with zero network calls', async () => {
    const net = guardNetwork();
    const loaded: string[] = [];
    const missing: string[] = [];
    const Loader = createVirtualLoaderClass(state.ghostVfs, {
      onLoaded: (path) => void loaded.push(path),
      onMissing: (path) => void missing.push(path),
    });
    const output = state.ghostOutput;

    const playlist = await load(Loader, GHOST_PLAYLIST_URL, 'text');
    expect(playlist.ok && dec.decode(playlist.bytes)).toBe(output.playlistText);

    const uris = playlistUris(output.playlistText);
    expect(uris).toContain('init.mp4');
    expect(uris.filter((u) => u.endsWith('.m4s'))).toEqual(output.segmentFileNames);

    for (const uri of uris) {
      const path = resolveAgainst(GHOST_PLAYLIST_URL, uri);
      expect(path, `${uri} resolves inside the VFS`).not.toBeNull();
      const result = await load(Loader, path!);
      expect(result.ok, `${uri} served`).toBe(true);
      if (!result.ok) continue;
      const index = output.segmentFileNames.indexOf(uri);
      const expected = uri === 'init.mp4' ? output.initSegment : output.mediaSegments[index]!;
      expect(result.bytes).toEqual(expected);
    }

    expect(missing).toEqual([]);
    expect(loaded).toHaveLength(uris.length + 1);
    expect(net.total()).toBe(0);
  });

  it.each(['1.6.13', '1.7.4'] as const)(
    '19.1 real hls.js %s loads the ghost playlist through the Virtual_Loader only',
    async (version) => {
      const net = guardNetwork();
      const collector = newCollector();
      const requested: string[] = [];
      const session = open(runtimes[version], state.ghostVfs, GHOST_PLAYLIST_URL, 'left', collector, {
        hooks: { onRequest: (path) => void requested.push(path) },
      });
      session.hls.loadSource(GHOST_PLAYLIST_URL);

      await vi.waitFor(() => expect(hlsEventNames(collector, 'left')).toContain(runtimes[version].Events.MANIFEST_LOADED));
      expect(requested).toContain('ghost/index.m3u8');
      expect(collector.recordsFor('left').some((r) => r.kind === 'loader-error')).toBe(false);
      expect(net.total()).toBe(0);
    },
  );
});

describe('Requirement 19.2: an absent URI fails locally, names the URI, and issues no fetch or XHR', () => {
  it.each(['1.6.13', '1.7.4'] as const)(
    '19.2 real hls.js %s: a missing playlist yields the diagnostic, an hls error record, and zero network calls',
    async (version) => {
      const net = guardNetwork();
      const collector = newCollector();
      const missing: Array<[string, string]> = [];
      const session = open(runtimes[version], new Map(), 'ghost/gone.m3u8', 'left', collector, {
        hooks: { onMissing: (path, diagnostic) => void missing.push([path, diagnostic]) },
      });
      session.hls.loadSource('https://cdn.customer.example/private/gone.m3u8?token=SECRET');

      await vi.waitFor(() => expect(collector.recordsFor('left').some((r) => r.kind === 'loader-error')).toBe(true));

      const loaderError = collector.recordsFor('left').find((r) => r.kind === 'loader-error')!;
      expect(loaderError.kind === 'loader-error' && loaderError.diagnostic).toBe('missing URI: private/gone.m3u8');
      expect(missing).toEqual([['private/gone.m3u8', 'missing URI: private/gone.m3u8']]);

      const errorEvent = collector
        .recordsFor('left')
        .find((r) => r.kind === 'hls-event' && r.name === runtimes[version].Events.ERROR);
      expect(errorEvent?.layer).toBe('player');
      expect(errorEvent?.kind === 'hls-event' && errorEvent.summary['details']).toBe('manifestLoadError');
      expect(errorEvent?.kind === 'hls-event' && errorEvent.summary['responseCode']).toBe(404);

      // The diagnostic names the path and nothing about the host or the token.
      const diagnostic = loaderError.kind === 'loader-error' ? loaderError.diagnostic : '';
      expect(diagnostic).not.toMatch(/cdn\.customer\.example|SECRET/);

      expect(decideReproduced(collector.records, missingUriSignature).reproduced).toBe(true);
      expect(net.total()).toBe(0);
    },
  );

  it('19.2 F2 missing segment: only the absent segment fails, the Comparator sees the missing-URI error', async () => {
    const net = guardNetwork();
    const graft = graftPreset('f2-missing-segment');
    const vfs = ghostOutputToVfs(graft.output, 'ghost');
    const collector = newCollector();
    const ctx: PlayerContext = { runtimeVersion: '1.7.4', playerId: 'left' };
    const session = open(runtimes['1.7.4'], vfs, GHOST_PLAYLIST_URL, 'left', collector, {
      hooks: { onMissing: (_path, diagnostic) => void collector.recordLoaderError(ctx, diagnostic) },
    });

    const outcomes: Array<[string, LoadOutcome]> = [];
    for (const uri of playlistUris(graft.output.playlistText)) {
      outcomes.push([uri, await load(session.loaderClass, resolveAgainst(GHOST_PLAYLIST_URL, uri)!)]);
    }
    const missingName = graft.output.segmentFileNames[graft.output.mediaSegments.findIndex((s) => s === null)]!;
    const failed = outcomes.filter(([, o]) => !o.ok);
    expect(failed.map(([uri]) => uri)).toEqual([missingName]);
    expect(failed[0]![1]).toEqual({ ok: false, code: 404, text: `missing URI: ghost/${missingName}` });

    const result = compare(expectationFor('F2', graft), collector.records);
    expect(result.firstDivergence).toBeNull();
    expect(result.layers.find((l) => l.layer === 'player')!.items.map((i) => [i.itemType, i.outcome])).toContainEqual([
      'missingUri',
      'match',
    ]);
    expect(net.total()).toBe(0);
  });
});

describe('Requirement 19.3: absolute http and https URIs resolve by path only', () => {
  const CDN_DIR = 'video/ghost';

  /** The F1 ghost under `video/ghost/`, with the playlist rewritten to absolute CDN URIs. */
  function cdnFixture() {
    const output = state.ghostOutput;
    const vfs = ghostOutputToVfs(output, CDN_DIR);
    const absolute = (uri: string, i: number): string =>
      `${i % 2 === 0 ? 'https' : 'http'}://cdn${i}.customer.example:${8000 + i}/${CDN_DIR}/${uri}?token=SECRET${i}#frag`;
    const rewritten = playlistUris(output.playlistText).map(absolute);
    return { output, vfs, rewritten };
  }

  it('19.3 resolves every absolute CDN URI from the VFS by path, ignoring scheme, host, port, query and hash', async () => {
    const net = guardNetwork();
    const { output, vfs, rewritten } = cdnFixture();
    const requested: string[] = [];
    const Loader = createVirtualLoaderClass(vfs, { onRequest: (path) => void requested.push(path) });

    for (const url of rewritten) {
      const result = await load(Loader, url);
      expect(result.ok, url).toBe(true);
    }
    const first = await load(Loader, rewritten[0]!);
    expect(first.ok && first.bytes).toEqual(output.initSegment);

    expect(requested.every((p) => p.startsWith(`${CDN_DIR}/`))).toBe(true);
    expect(requested.join('\n')).not.toMatch(/customer\.example|SECRET|https?:/);
    expect(net.total()).toBe(0);
  });

  it('19.3 an absolute URI with no entry fails with the missing-URI diagnostic and no fallback to the remote host', async () => {
    const net = guardNetwork();
    const { vfs } = cdnFixture();
    const Loader = createVirtualLoaderClass(vfs);
    const result = await load(Loader, `https://cdn.customer.example/video/elsewhere/s1.m4s?token=SECRET`);
    expect(result).toEqual({ ok: false, code: 404, text: 'missing URI: video/elsewhere/s1.m4s' });
    expect(net.total()).toBe(0);
  });

  it.each(['1.6.13', '1.7.4'] as const)(
    '19.3 real hls.js %s loads an absolute https playlist URL from the VFS',
    async (version) => {
      const net = guardNetwork();
      const { vfs } = cdnFixture();
      const collector = newCollector();
      const requested: string[] = [];
      const session = open(runtimes[version], vfs, `${CDN_DIR}/index.m3u8`, 'left', collector, {
        hooks: { onRequest: (path) => void requested.push(path) },
      });
      session.hls.loadSource(`https://cdn.customer.example/${CDN_DIR}/index.m3u8?token=SECRET`);
      await vi.waitFor(() => expect(hlsEventNames(collector, 'left')).toContain(runtimes[version].Events.MANIFEST_LOADED));
      expect(requested[0]).toBe(`${CDN_DIR}/index.m3u8`);
      expect(collector.recordsFor('left').some((r) => r.kind === 'loader-error')).toBe(false);
      expect(net.total()).toBe(0);
    },
  );
});

describe('Requirement 20.2: Hls.version must equal the selected pinned version', () => {
  it('20.2 the package pins, the runtime list, and each loaded build agree', async () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['hls.js']).toBe('1.7.4');
    expect(pkg.dependencies['hls-v16']).toBe('npm:hls.js@1.6.13');
    expect([...PINNED_RUNTIME_VERSIONS].sort()).toEqual(['1.6.13', '1.7.4']);
    for (const version of PINNED_RUNTIME_VERSIONS) {
      expect(String(runtimes[version].Hls.version)).toBe(version);
    }
  });

  it('20.2 a build that reports another version is rejected with a displayable error and no player is created', () => {
    // The real 1.6.13 build presented as if it were the selected 1.7.4.
    const wrongClass = runtimes['1.6.13'].Hls;
    const result = createPinnedRuntime('1.7.4', wrongClass);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ kind: 'runtime-version-mismatch', expected: '1.7.4', actual: '1.6.13' });
    expect(result.error.kind === 'runtime-version-mismatch' && result.error.message).toMatch(/1\.7\.4.*1\.6\.13/);

    // A hand-built runtime that lies about its version is stopped at session creation.
    const createHls = vi.spyOn(runtimes['1.6.13'], 'createHls');
    const lying: PinnedRuntime = { ...runtimes['1.6.13'], version: '1.7.4' };
    const collector = newCollector();
    const session = createPlayerSession({
      runtime: lying,
      vfs: state.ghostVfs,
      playlistUrl: GHOST_PLAYLIST_URL,
      playerId: 'left',
      collector,
    });
    expect(session.ok).toBe(false);
    expect(!session.ok && session.error).toMatchObject({
      kind: 'runtime-version-mismatch',
      expected: '1.7.4',
      actual: '1.6.13',
    });
    expect(createHls).not.toHaveBeenCalled();
    expect(collector.records).toHaveLength(0);
  });
});

describe('Requirement 21.3: every stored record carries exactly one Evidence_Layer', () => {
  const LAYER_OF_KIND: Record<TelemetryKind, EvidenceLayer> = {
    rvfc: 'observable',
    'audio-onset': 'observable',
    'layer-status': 'observable',
    waiting: 'player',
    buffered: 'player',
    timestampOffset: 'player',
    'hls-event': 'player',
    'loader-error': 'player',
    'media-event': 'player',
    stimulus: 'player',
    structural: 'structural',
  };

  it('21.3 the record type refuses a layer that does not belong to the kind', () => {
    // @ts-expect-error a `player` layer cannot be paired with the observable `rvfc` kind
    const bad: TelemetryRecord = { seq: 0, t: 0, runtimeVersion: '1.7.4', playerId: 'x', layer: 'player', kind: 'rvfc', mediaTime: 0, presentationTime: 0 };
    expect(bad.kind).toBe('rvfc');
  });

  it('21.3 a full two-player session emits only single-layer records, in the layer fixed by the record kind', async () => {
    const collector = newCollector();
    const emitted: TelemetryRecord[] = [];
    collector.subscribe((event) => {
      if (event.type === 'record') emitted.push(event.record);
    });

    // Left: real hls.js 1.7.4 loading the ghost stream, with rVFC. Right: 1.6.13 on a missing playlist, no rVFC.
    const left = videoRig(true);
    const right = videoRig(false);
    const leftSession = open(runtimes['1.7.4'], state.ghostVfs, GHOST_PLAYLIST_URL, 'left', collector, { video: left.video });
    const rightSession = open(runtimes['1.6.13'], new Map(), 'ghost/gone.m3u8', 'right', collector, { video: right.video });
    leftSession.hls.loadSource(GHOST_PLAYLIST_URL);
    rightSession.hls.loadSource('ghost/gone.m3u8');
    await vi.waitFor(() => {
      expect(hlsEventNames(collector, 'left')).toContain(runtimes['1.7.4'].Events.MANIFEST_LOADED);
      expect(collector.recordsFor('right').some((r) => r.kind === 'loader-error')).toBe(true);
    });

    left.setBuffered([[0, 2], [3.25, 5.25]]);
    left.fire('progress');
    left.fire('waiting');
    left.fire('playing');
    left.present(1.96);
    left.present(3.25);
    for (const m of measureAllStructural(state.ghostOutput)) collector.recordStructural(leftSession.context, m.analysis, m.summary);
    collector.recordAudioOnset(leftSession.context, 1.0, 0.5);
    collector.recordTimestampOffset(leftSession.context, 'video', { timestampOffset: 1.25 });
    Object.defineProperty(left.video, 'currentTime', { configurable: true, get: () => 0, set: () => undefined });
    expect(requestSeek(leftSession, 3.3, 'foundations').ok).toBe(true);

    const records = collector.records;
    expect(records.length).toBeGreaterThan(10);
    // Every record that was ever emitted is stored, and vice versa (nothing evicted at this size).
    expect(emitted.map((r) => r.seq)).toEqual(records.map((r) => r.seq));

    const layersSeen = new Set<string>();
    const kindsSeen = new Set<TelemetryKind>();
    for (const record of records) {
      expect(Object.keys(record).filter((k) => k === 'layer'), `record #${record.seq} has one layer key`).toHaveLength(1);
      expect(typeof record.layer).toBe('string');
      expect(['structural', 'player', 'observable']).toContain(record.layer);
      expect(record.layer, `${record.kind} -> ${LAYER_OF_KIND[record.kind]}`).toBe(LAYER_OF_KIND[record.kind]);
      layersSeen.add(record.layer);
      kindsSeen.add(record.kind);
    }
    expect([...layersSeen].sort()).toEqual(['observable', 'player', 'structural']);
    for (const kind of ['rvfc', 'layer-status', 'audio-onset', 'structural', 'stimulus', 'timestampOffset', 'hls-event', 'loader-error', 'buffered', 'waiting', 'media-event'] as const) {
      expect(kindsSeen.has(kind), `kind ${kind} was exercised`).toBe(true);
    }
  });
});

describe('Requirement 21.4: "reproduced" needs a matching player or observable record', () => {
  function brokenSession(withRvfc: boolean) {
    const collector = newCollector();
    const rig = videoRig(withRvfc);
    const session = open(runtimes['1.7.4'], state.ghostVfs, GHOST_PLAYLIST_URL, 'left', collector, { video: rig.video });
    return { collector, rig, session };
  }

  const patchDiff = (): ReturnType<typeof applyCandidatePatch> => applyCandidatePatch(state.ghostOutput, 'F1');

  function issueFor(decision: ReturnType<typeof decideReproduced>): string {
    const patch = patchDiff();
    if (isTypedError(patch)) throw new Error('patch failed');
    return renderIssueMarkdown({
      faultExperiment: 'F1',
      hlsVersion: '1.7.4',
      playerConfig: {},
      recipeLink: 'f1',
      evidence: decision.reproduced
        ? decision.evidence.map((e) => ({ layer: e.layer, text: `${e.kind} record`, matchesFaultSignature: true }))
        : [{ layer: 'structural', text: 'tfdt jump of +1.25 s on segment 2', matchesFaultSignature: decision.reproduced }],
      trace: [],
      candidatePatchDiff: patch.diff,
    });
  }

  it('21.4 structural evidence, stimuli and the unavailable-layer note never flip the label or the issue wording', () => {
    const { collector, rig, session } = brokenSession(false); // no rVFC, so a layer-status note exists
    for (const m of measureAllStructural(state.ghostOutput)) collector.recordStructural(session.context, m.analysis, m.summary);
    Object.defineProperty(rig.video, 'currentTime', { configurable: true, get: () => 0, set: () => undefined });
    requestSeek(session, 3.3, 'foundations');

    const kinds = new Set(collector.records.map((r) => r.kind));
    expect(kinds.has('structural') && kinds.has('stimulus') && kinds.has('layer-status')).toBe(true);

    const decision = decideReproduced(collector.records, f1Signature());
    expect(decision).toEqual({ reproduced: false, label: NOT_OBSERVED_LABEL });
    const markdown = issueFor(decision);
    expect(markdown).not.toMatch(/reproduced/i);
    expect(markdown).toMatch(/structurally present/i);
  });

  it('21.4 a player-layer buffered hole from the playback session makes F1 reproduced and unlocks the issue wording', () => {
    const { collector, rig, session } = brokenSession(true);
    for (const m of measureAllStructural(state.ghostOutput)) collector.recordStructural(session.context, m.analysis, m.summary);
    rig.setBuffered([[0, 2], [3.25, 5.25]]);
    rig.fire('progress');

    const decision = decideReproduced(collector.records, f1Signature(), { runtimeVersion: '1.7.4' });
    expect(decision.reproduced).toBe(true);
    if (!decision.reproduced) return;
    expect(decision.evidence.length).toBeGreaterThan(0);
    expect(decision.evidence.every((e) => e.layer === 'player' || e.layer === 'observable')).toBe(true);
    expect(decision.evidence.some((e) => e.kind === 'buffered')).toBe(true);
    expect(issueFor(decision)).toMatch(/was reproduced in real playback on hls\.js `1\.7\.4`/);

    // The same session read for the other runtime has no evidence, so it stays unlabeled.
    expect(decideReproduced(collector.records, f1Signature(), { runtimeVersion: '1.6.13' })).toEqual({
      reproduced: false,
      label: NOT_OBSERVED_LABEL,
    });
  });
});

describe('Requirement 21.6: observable layer unavailable without requestVideoFrameCallback', () => {
  it('21.6 marks observable unavailable, keeps recording the player layer, and the Comparator reports it', async () => {
    const collector = newCollector();
    const rig = videoRig(false);
    expect('requestVideoFrameCallback' in rig.video && typeof rig.video.requestVideoFrameCallback).toBe('undefined');
    const session = open(runtimes['1.7.4'], state.ghostVfs, GHOST_PLAYLIST_URL, 'left', collector, { video: rig.video });

    expect(collector.observableStatus).toBe('unavailable');
    const notes = collector.records.filter((r) => r.kind === 'layer-status');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.layer).toBe('observable');

    session.hls.loadSource(GHOST_PLAYLIST_URL);
    await vi.waitFor(() => expect(hlsEventNames(collector, 'left')).toContain(runtimes['1.7.4'].Events.MANIFEST_LOADED));
    for (const m of measureAllStructural(state.ghostOutput)) collector.recordStructural(session.context, m.analysis, m.summary);
    rig.setBuffered([[0, 2], [3.25, 5.25]]);
    rig.fire('progress');
    rig.fire('waiting');

    const kinds = new Set(collector.records.map((r) => r.kind));
    expect(kinds.has('hls-event') && kinds.has('buffered') && kinds.has('waiting')).toBe(true);
    expect(kinds.has('rvfc')).toBe(false);

    const result = compare(expectationFor('F1', { recipe: state.recipe, output: state.ghostOutput }), collector.records);
    expect(result.layers.find((l) => l.layer === 'observable')).toMatchObject({ status: 'not-measured', reason: 'unavailable' });
    expect(result.layers.find((l) => l.layer === 'player')!.status).toBe('matched');
    expect(result.measuredLayers).toEqual(['structural', 'player']);
    expect(result.outcome).toEqual({ kind: 'match', measuredLayers: ['structural', 'player'] });
    expect(result.statement).toContain('observable (unavailable)');

    // Clearing the buffers (as a runtime switch does) does not hide the unavailability.
    collector.clear();
    expect(collector.observableStatus).toBe('unavailable');
    expect(collector.records.filter((r) => r.kind === 'layer-status')).toHaveLength(1);
  });
});

describe('Requirement 22.5: the Comparator highlights the first divergence with layer, runtime and time', () => {
  /** Plays a stream on `runtime` and records structural, player and observable evidence. */
  function play(
    collector: TelemetryCollector,
    playerId: string,
    version: RuntimeVersion,
    output: GhostStreamOutput,
    ranges: Array<[number, number]>,
    frames: number[],
  ): void {
    const rig = videoRig(true);
    const session = open(runtimes[version], ghostOutputToVfs(output, 'ghost'), GHOST_PLAYLIST_URL, playerId, collector, {
      video: rig.video,
    });
    for (const m of measureAllStructural(output)) collector.recordStructural(session.context, m.analysis, m.summary);
    rig.setBuffered(ranges);
    rig.fire('progress');
    for (const mediaTime of frames) rig.present(mediaTime);
  }

  it('22.5 patched playback diverges from the F1 expectation, naming layer, runtime version and time', () => {
    const patch = applyCandidatePatch(state.ghostOutput, 'F1');
    if (isTypedError(patch)) throw new Error('patch failed');
    const collector = newCollector();
    // Continuous buffer and smooth frames: no [2.00, 3.25) hole is observed.
    play(collector, 'right', '1.7.4', patch.output, [[0, 9.25]], [1.9, 1.95, 2.0, 2.04]);

    const result = compare(expectationFor('F1', { recipe: state.recipe, output: state.ghostOutput }), collector.records);
    expect(result.outcome.kind).toBe('divergence');
    const first = result.firstDivergence!;
    expect(['player', 'observable']).toContain(first.layer);
    expect(first.runtimeVersion).toBe('1.7.4');
    expect(first.timeMs).toBe(Math.min(...result.divergences.map((d) => d.timeMs)));
    expect(first.expected).toMatch(/\[2, 3\.25\)/);
    expect(first.description).toBe(
      `First divergence at the ${first.layer} layer (hls.js 1.7.4, t=${first.timeMs} ms${first.timeBasis === 'end-of-observation' ? ' (end of observation)' : ''}): expected ${first.expected}; observed ${first.observed}.`,
    );
    expect(result.statement.startsWith(first.description)).toBe(true);
    expect(result.divergences.map((d) => d.layer).sort()).toEqual(['observable', 'player']);
    expect(result.reproduced.byRuntime).toEqual([{ runtimeVersion: '1.7.4', decision: { reproduced: false, label: NOT_OBSERVED_LABEL } }]);
  });

  it('22.5 a structural value that differs from the expectation is the first divergence, with the record time', () => {
    const collector = newCollector();
    // A recipient who received the F5 stream (+30.0 s jump) while the sender expected the F1 hole.
    const other = graftPreset('f5-absorbed-jump');
    const rig = videoRig(true);
    const session = open(runtimes['1.6.13'], ghostOutputToVfs(other.output, 'ghost'), GHOST_PLAYLIST_URL, 'left', collector, { video: rig.video });
    const records = measureAllStructural(other.output).map((m) => collector.recordStructural(session.context, m.analysis, m.summary));

    // Only the structural layer was measured here, so the structural value is the one that can diverge.
    const result = compare(
      expectationFor('F1', { recipe: state.recipe, output: state.ghostOutput }),
      collector.records.filter((r) => r.layer === 'structural'),
    );
    expect(result.firstDivergence).toMatchObject({
      layer: 'structural',
      runtimeVersion: '1.6.13',
      timeBasis: 'record',
      itemType: 'holes',
      expected: 'holes 2..13/4',
    });
    expect(result.firstDivergence!.observed).not.toBe('holes 2..13/4');
    expect(result.firstDivergence!.timeMs).toBe(records.find((r) => r.kind === 'structural' && r.analysis === 'holes')!.t);
  });
});

describe('Requirement 22.6: no divergence reports a match for the measured layers', () => {
  it('22.6 the broken F1 stream matches the expectation on all three layers', () => {
    const collector = newCollector();
    const rig = videoRig(true);
    const session = open(runtimes['1.7.4'], state.ghostVfs, GHOST_PLAYLIST_URL, 'left', collector, { video: rig.video });
    for (const m of measureAllStructural(state.ghostOutput)) collector.recordStructural(session.context, m.analysis, m.summary);
    rig.setBuffered([[0, 2], [3.25, 5.25]]);
    rig.fire('progress');
    rig.present(1.96);
    rig.present(3.25);

    const result = compare(expectationFor('F1', { recipe: state.recipe, output: state.ghostOutput }), collector.records);
    expect(result.firstDivergence).toBeNull();
    expect(result.divergences).toEqual([]);
    expect(result.outcome).toEqual({ kind: 'match', measuredLayers: ['structural', 'player', 'observable'] });
    expect(result.notMeasuredLayers).toEqual([]);
    expect(result.statement).toBe(
      'Observations match the expectation for the measured layers: structural, player, observable.',
    );
    const decision = result.reproduced.byRuntime.find((r) => r.runtimeVersion === '1.7.4')!.decision;
    expect(decision.reproduced).toBe(true);
  });

  it('22.6 a match names only the layers actually measured and never claims one for an unmeasured layer', () => {
    const collector = newCollector();
    const rig = videoRig(true);
    const session = open(runtimes['1.7.4'], state.ghostVfs, GHOST_PLAYLIST_URL, 'left', collector, { video: rig.video });
    // Structural only: the player never ran, so only the structural layer was measured.
    for (const m of measureAllStructural(state.ghostOutput)) collector.recordStructural(session.context, m.analysis, m.summary);
    const structuralOnly = compare(expectationFor('F1', { recipe: state.recipe, output: state.ghostOutput }), collector.records.filter((r) => r.layer === 'structural'));
    expect(structuralOnly.outcome).toEqual({ kind: 'match', measuredLayers: ['structural'] });
    expect(structuralOnly.statement).toBe(
      'Observations match the expectation for the measured layers: structural. Not measured: player, observable.',
    );
    expect(structuralOnly.reproduced.byRuntime).toEqual([]);
  });
});

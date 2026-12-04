/**
 * Recipient mode traceability suite (task 17.3; Requirements 22.1, 22.2, 22.4, 22.7; Architecture
 * Invariants 2 and 4). One `describe` per requirement id.
 *
 * It runs the real AppShell and RecipientView in recipient mode through the existing DI seams
 * (`recipient.loadDonors`, `recipient.readPack`, `recipient.replay = { loadRuntime, createSession }`,
 * `recipient.onReplayFinished`). The pinned `hls.js` classes are replaced by a minimal fake `Hls`,
 * because happy-dom has no Media Source Extensions. Core, the machine, the sealed holder, the replay
 * driver, the reveal handler, and the Comparator are real. `compare` is wrapped in a spy.
 *
 * Audit of tasks 17.1 and 17.2 (`recipient.test.tsx`, `recipient-replay.test.tsx`). Already covered,
 * and not repeated here: the three typed hash reasons (one hash each), the PackAllowlistError path,
 * the reducer's transition table, the sentinel walk for one ZIP at the replaying phase and after one
 * finished side, the machine-level order for a hash entry, the reveal for F1 (match, divergence,
 * hole-in-both), the single F1 diff row after both replays, and the F2 missing-segment diff text.
 * Added here:
 *  22.1  sentinels at loading, replaying, running, and one side finished (DOM, React, store, collector,
 *        driver inputs); the LoadOutcome of a ZIP and of a link; the instant before `revealing`;
 *        derived (link) expectation texts sealed too; stray `#`, cut recipe JSON, and other hash
 *        variants; empty fragment; each error path with real session and loader spies.
 *  22.2  the order observed in the DOM; every illegal event at every state on the live machine; the
 *        driver starts only after the Start gesture; `compare` runs only after both sides, in either
 *        order, and not on a repeated `ended`.
 *  22.4  expectation sealed while one side runs (four orderings); an invalid expectation is not echoed.
 *  22.7  the diff equals Core's patch diff and is next to the measured difference only after both
 *        replays, for F1, F2 phantom gap, and a ZIP; four one-side-running cases; the F2 missing segment.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { unzipSync } from 'fflate';
import {
  applyCandidatePatch,
  buildF1Recipe,
  buildPack,
  canonicalRecipeJson,
  decodeHash,
  graftGhostStream,
  isTypedError,
  toBase64Url,
  verifyProvenance,
} from '@ghost-stream/core';
import type { PatchDiff, SenderExpectation, TimelineRecipe } from '@ghost-stream/core';
import { loadDonorTemplates } from '../app-data';
import type { DonorTemplates } from '../app-data';
import { compare, encodeSenderExpectation, makeRat } from '../comparator';
import { createBlindReplayMachine, loadRecipientEntry } from '../recipient';
import type { BlindReplayEvent, BlindReplayMachine, LoadOutcome, RecipientOptions, RevealedContext } from '../recipient';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import type { CreateSession } from '../engine';
import { TelemetryCollector } from '../telemetry';
import type { PerformanceSource } from '../telemetry';
import { AppShell, createWorkbenchStore } from '../ui';
import type { InitialStateLoader, WorkbenchStore } from '../ui';
import type { AppShellProps } from '../ui/app-shell';

const compareProbe = vi.hoisted(() => ({ onCall: null as null | (() => void) }));
vi.mock('../comparator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comparator')>();
  return {
    ...actual,
    compare: vi.fn((...args: Parameters<typeof actual.compare>) => {
      compareProbe.onCall?.();
      return actual.compare(...args);
    }),
  };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pendingLoader: InitialStateLoader = () => new Promise(() => undefined);
const emptySource: PerformanceSource = { getEntries: () => [] };

// ---------------------------------------------------------------------------------------------
// Sentinels. Each is unique and sits in a different field of the pack's Sender_Expectation.

const S = {
  noteA: 'SENTINEL-NOTE-A-31c9e07b',
  noteB: 'SENTINEL-NOTE-B-9a42d6f1',
  observationKey: 'SENTINEL-OBSERVATION-KEY-e5508b3c',
  predictionKey: 'SENTINEL-PREDICTION-KEY-0d7f2a64',
  invalid: 'SENTINEL-INVALID-TYPE-77be13c8',
  forged: 'SENTINEL-FORGED-EVENT-4c0a9e15',
} as const;
const PACK_SENTINELS = [S.noteA, S.noteB, S.observationKey, S.predictionKey];
const NOTE_SENTINELS = [S.noteA, S.noteB];

function senderExpectation(): SenderExpectation {
  const base = encodeSenderExpectation({
    faultExperiment: 'F1',
    predictions: [{ layer: 'structural', type: 'holes', holes: [{ start: makeRat(2n, 1n)!, end: makeRat(13n, 4n)! }] }],
    notes: [S.noteA],
    senderObservations: [{ layer: 'player', type: 'bufferedHole', start: 2, end: 3.25 }],
  });
  return {
    ...base,
    // Extra keys that the parser ignores, so they can only be seen in React state, never in the DOM.
    structuralPredictions: [
      ...base.structuralPredictions,
      { faultExperiment: 'F1', prediction: JSON.stringify({ type: 'note', text: S.noteB, marker: S.predictionKey }) },
    ],
    senderObservations: base.senderObservations.map((o) => ({
      ...o,
      record: { ...(o.record as Record<string, unknown>), marker: S.observationKey },
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Fixtures

let donors: DonorTemplates;
let sentinelPack: Uint8Array;
let invalidPack: Uint8Array;

function packOf(expectation: SenderExpectation): Uint8Array {
  const recipe = buildF1Recipe();
  const donor = donors.byId['donor-video-2s'];
  const broken = graftGhostStream(recipe, donor);
  if (isTypedError(broken)) throw new Error('graft failed');
  const patched = applyCandidatePatch(broken, 'F1');
  if (isTypedError(patched)) throw new Error('patch failed');
  const report = verifyProvenance(broken, recipe, donor);
  const zip = buildPack({ recipe, broken, patched: patched.output, report, senderExpectation: expectation });
  if (isTypedError(zip)) throw new Error(`buildPack failed: ${JSON.stringify(zip)}`);
  return zip;
}

beforeAll(async () => {
  const loaded = await loadDonorTemplates();
  if (isTypedError(loaded)) throw new Error(`donors failed: ${JSON.stringify(loaded)}`);
  donors = loaded as DonorTemplates;
  sentinelPack = packOf(senderExpectation());
  invalidPack = packOf({
    schemaVersion: 1,
    structuralPredictions: [{ faultExperiment: 'F1', prediction: JSON.stringify({ layer: 'structural', type: S.invalid }) }],
    senderObservations: [],
  });
}, 60_000);

const loadDonors = (): Promise<DonorTemplates> => Promise.resolve(donors);
const F1_HASH = '#p1.f1-tfdt-jump.1.0.0';
const F2_PHANTOM_HASH = '#p1.f2-phantom-gap.1.0.0';
const F2_MISSING_HASH = '#p1.f2-missing-segment.1.0.0';

/** The Candidate_Patch diff that Core computes for a built-in preset hash. */
function coreDiffOf(hash: string): PatchDiff {
  const recipe = decodeHash(hash) as TimelineRecipe;
  const donor = donors.byId[recipe.donorId as 'donor-video-2s'];
  const broken = graftGhostStream(recipe, donor);
  if (isTypedError(broken)) throw new Error('graft failed');
  const patched = applyCandidatePatch(broken, recipe.faultExperiment);
  if (isTypedError(patched)) throw new Error('patch failed');
  return patched.diff;
}
const diffValueText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

// ---------------------------------------------------------------------------------------------
// Fake Hls

const EVENTS = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError', FRAG_LOADED: 'hlsFragLoaded' };
interface FakeHlsInstance {
  emit(event: string, data?: unknown): void;
}
function makeFakeRuntime(version: RuntimeVersion): PinnedRuntime {
  class FakeHls implements FakeHlsInstance {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => true;
    readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
    constructor(readonly config: Record<string, unknown>) {}
    on(event: string, handler: (event: string, data: unknown) => void): void {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(handler);
    }
    off(event: string, handler: (event: string, data: unknown) => void): void {
      this.handlers.get(event)?.delete(handler);
    }
    emit(event: string, data: unknown = {}): void {
      for (const handler of [...(this.handlers.get(event) ?? [])]) handler(event, data);
    }
    loadSource(): void {}
    attachMedia(): void {}
    stopLoad(): void {}
    destroy(): void {
      this.handlers.clear();
    }
  }
  const made = createPinnedRuntime(version, FakeHls as unknown as PinnedHlsClass);
  if (!made.ok) throw new Error('fake runtime must match its own version');
  return made.value as PinnedRuntime;
}

// ---------------------------------------------------------------------------------------------
// Harness

type Side = 'broken' | 'patched';
interface MountOptions {
  readonly hash?: string;
  readonly pack?: Uint8Array;
  /** Replaces the donor loader, for example to hold the load. */
  readonly loadDonors?: () => Promise<DonorTemplates>;
  readonly onReplayFinished?: RecipientOptions['onReplayFinished'];
}
interface Harness {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly store: WorkbenchStore;
  readonly collector: TelemetryCollector;
  readonly loadRuntime: ReturnType<typeof vi.fn>;
  readonly createSession: ReturnType<typeof vi.fn>;
  readonly donorLoads: ReturnType<typeof vi.fn>;
  readonly sessions: PlayerSession[];
  /** Sides that this test finished, so a `compare` call can be checked against them. */
  readonly finished: Set<Side>;
  readonly unmount: () => Promise<void>;
}
const mounted: Harness[] = [];
const unmounted = new WeakSet<Harness>();

async function mount(options: MountOptions = {}): Promise<Harness> {
  const runtime = makeFakeRuntime('1.7.4');
  const runtime16 = makeFakeRuntime('1.6.13');
  const loadRuntime = vi.fn(async (version: RuntimeVersion) => ({ ok: true as const, value: version === '1.7.4' ? runtime : runtime16 }));
  const sessions: PlayerSession[] = [];
  const createSession = vi.fn<CreateSession>((sessionOptions) => {
    const result = createPlayerSession(sessionOptions);
    if (result.ok) sessions.push(result.value);
    return result;
  });
  const donorLoads = vi.fn(options.loadDonors ?? loadDonors);
  const collector = new TelemetryCollector();
  const packFile = options.pack === undefined ? null : new File([options.pack as BlobPart], 'pack.zip', { type: 'application/zip' });
  const store = createWorkbenchStore(packFile === null ? {} : { packFile });
  if (options.hash !== undefined) window.location.hash = options.hash;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const recipient: AppShellProps['recipient'] = {
    loadDonors: donorLoads,
    replay: { loadRuntime: loadRuntime as never, createSession },
    ...(options.onReplayFinished !== undefined ? { onReplayFinished: options.onReplayFinished } : {}),
  };
  await act(async () => {
    root.render(
      <AppShell
        store={store}
        telemetry={collector}
        loadInitialState={pendingLoader}
        performanceSource={emptySource}
        origin="http://localhost:3000"
        recipient={recipient}
      />,
    );
  });
  const harness: Harness = {
    container,
    root,
    store,
    collector,
    loadRuntime,
    createSession,
    donorLoads,
    sessions,
    finished: new Set(),
    unmount: async () => {
      if (unmounted.has(harness)) return;
      unmounted.add(harness);
      await act(async () => root.unmount());
      container.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

const q = (c: HTMLElement, id: string): HTMLElement | null => c.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must(c: HTMLElement, id: string): HTMLElement {
  const el = q(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const text = (h: Harness, id: string): string => must(h.container, id).textContent ?? '';
const stateOf = (h: Harness): string | null => q(h.container, 'recipient-shell')?.getAttribute('data-state') ?? null;
const stepStatuses = (h: Harness): string[] =>
  ['loading', 'replaying', 'revealing', 'compared'].map((s) => must(h.container, `step-${s}`).getAttribute('data-status') ?? '');

async function until(condition: () => boolean, label: string, rounds = 600): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function settle(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}
const sessionOf = (h: Harness, side: Side): PlayerSession => {
  const found = [...h.sessions].reverse().find((s) => s.id === `recipient-${side}` && s.state !== 'destroyed');
  if (found === undefined) throw new Error(`no live ${side} session`);
  return found;
};

async function open(options: MountOptions): Promise<Harness> {
  const h = await mount(options);
  await until(() => stateOf(h) === 'replaying', 'replaying');
  return h;
}
async function start(h: Harness, sessions = 2): Promise<void> {
  await click(must(h.container, 'start-replay'));
  await until(() => h.sessions.filter((s) => s.state !== 'destroyed').length >= sessions, 'sessions');
}
async function end(h: Harness, side: Side): Promise<void> {
  h.finished.add(side);
  await act(async () => {
    must(h.container, `recipient-video-${side}`).dispatchEvent(new Event('ended'));
  });
}
async function fatal(h: Harness, side: Side): Promise<void> {
  h.finished.add(side);
  await act(async () => {
    (sessionOf(h, side).hls as unknown as FakeHlsInstance).emit(EVENTS.ERROR, { fatal: true, details: 'manifestLoadError' });
  });
}
const finish = (h: Harness, side: Side, how: 'ended' | 'fatal'): Promise<void> => (how === 'ended' ? end(h, side) : fatal(h, side));

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.location.hash = '';
  vi.mocked(compare).mockClear();
  compareProbe.onCall = null;
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  xhrSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
});
afterEach(async () => {
  for (const h of mounted.splice(0)) await h.unmount();
  window.location.hash = '';
  compareProbe.onCall = null;
  vi.unstubAllGlobals();
});
const noNetwork = (): void => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
};
/** Nothing was played: no loader call, no session, no telemetry, no Comparator call, no video node. */
function expectNothingPlayed(h: Harness): void {
  expect(h.loadRuntime).not.toHaveBeenCalled();
  expect(h.createSession).not.toHaveBeenCalled();
  expect(h.sessions).toHaveLength(0);
  expect(h.collector.records).toHaveLength(0);
  expect(vi.mocked(compare)).not.toHaveBeenCalled();
}

// ---------------------------------------------------------------------------------------------
// Probes

type FiberLike = { stateNode?: { current?: FiberLike } | null; child: FiberLike | null; sibling: FiberLike | null; memoizedProps: unknown; memoizedState: unknown };

/** True when any string inside `value` contains `needle`. Skips functions, DOM nodes, and byte arrays. */
function deepContains(value: unknown, needle: string, seen = new WeakSet<object>(), depth = 0): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (value === null || typeof value !== 'object' || depth > 40) return false;
  if (typeof Node !== 'undefined' && value instanceof Node) return false;
  if (ArrayBuffer.isView(value) || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Map) return [...value].some(([k, v]) => deepContains(k, needle, seen, depth + 1) || deepContains(v, needle, seen, depth + 1));
  if (value instanceof Set) return [...value].some((v) => deepContains(v, needle, seen, depth + 1));
  return Reflect.ownKeys(value).some((key) => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d !== undefined && 'value' in d && deepContains(d.value, needle, seen, depth + 1);
  });
}
function reactTreeContains(container: HTMLElement, needle: string): boolean {
  const key = Object.keys(container).find((k) => k.startsWith('__reactContainer$'));
  if (key === undefined) throw new Error('the React root fiber was not found');
  const hostRoot = (container as unknown as Record<string, FiberLike>)[key]!;
  const stack: FiberLike[] = [hostRoot.stateNode?.current ?? hostRoot];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    if (deepContains(fiber.memoizedProps, needle, new WeakSet())) return true;
    let hook = fiber.memoizedState as { memoizedState: unknown; next: unknown } | null;
    let guard = 0;
    while (hook !== null && typeof hook === 'object' && guard++ < 200) {
      if (deepContains(hook.memoizedState, needle, new WeakSet())) return true;
      hook = hook.next as typeof hook;
    }
    if (fiber.child !== null) stack.push(fiber.child);
    if (fiber.sibling !== null) stack.push(fiber.sibling);
  }
  return false;
}
const jsonOf = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? `bytes:${v.length}` : v instanceof File ? v.name : v,
  );

/** No pack sentinel in the DOM, React props and state, the store, the collector, or the driver inputs. */
function expectSealed(h: Harness, label: string): void {
  for (const sentinel of PACK_SENTINELS) {
    expect(document.body.innerHTML, `${label}: DOM`).not.toContain(sentinel);
    expect(h.container.textContent, `${label}: text`).not.toContain(sentinel);
    expect(reactTreeContains(h.container, sentinel), `${label}: React props and state`).toBe(false);
    expect(deepContains(h.store.getState(), sentinel), `${label}: store`).toBe(false);
    expect(jsonOf(h.store.getState()), `${label}: store JSON`).not.toContain(sentinel);
    expect(deepContains(h.collector.records, sentinel), `${label}: telemetry records`).toBe(false);
    expect(deepContains(h.createSession.mock.calls, sentinel), `${label}: createSession inputs`).toBe(false);
    expect(deepContains(h.loadRuntime.mock.calls, sentinel), `${label}: loadRuntime inputs`).toBe(false);
  }
}

function deferred(): { promise: Promise<DonorTemplates>; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise: gate.then(() => donors), release };
}

// =============================================================================================
describe('Requirement 22.1 — a Blind_Replay_Session loads the recipe and the Ghost_Stream_Output, not the Sender_Expectation', () => {
  it.each(['hash', 'zip'] as const)('22.1 opening from a %s enters loading, then replaying, and plays nothing until Start', async (source) => {
    const gate = deferred();
    const h = await mount(source === 'hash' ? { hash: F1_HASH, loadDonors: () => gate.promise } : { pack: sentinelPack, loadDonors: () => gate.promise });
    expect(stateOf(h)).toBe('loading');
    expect(stepStatuses(h)).toEqual(['current', 'upcoming', 'upcoming', 'upcoming']);
    expect(must(h.container, 'recipient-shell').getAttribute('data-source')).toBe(source);
    expect(q(h.container, 'recipient-videos')).toBeNull();
    await act(async () => gate.release());
    await until(() => stateOf(h) === 'replaying', 'replaying');
    expect(stepStatuses(h)).toEqual(['done', 'current', 'upcoming', 'upcoming']);
    expect(must(h.container, 'provenance-overall').textContent).toBe('pass');
    expect(must(h.container, 'provenance-panel').textContent).toContain(source === 'hash' ? 'regrafted here' : 'received files');
    expect(h.donorLoads).toHaveBeenCalledTimes(1);
    expect(q(h.container, 'reveal-panel')).toBeNull();
    expectNothingPlayed(h);
    noNetwork();
  }, 30_000);

  it('22.1 the loaded data of a ZIP is the recipe and the Ghost_Stream_Output only, and no sentinel is in it', async () => {
    // Positive control: the pack really carries the sentinels in its sender-expectation entry.
    const stored = new TextDecoder().decode(unzipSync(sentinelPack)['sender-expectation.json']);
    for (const sentinel of PACK_SENTINELS) expect(stored).toContain(sentinel);

    const outcome = await loadRecipientEntry(
      { kind: 'zip', fileName: 'pack.zip', size: sentinelPack.length, read: () => Promise.resolve(sentinelPack) },
      { loadDonors },
    );
    if (!outcome.ok) throw new Error(`load failed: ${JSON.stringify(outcome.error)}`);
    expect(Object.keys(outcome).sort()).toEqual(['entry', 'expectationSource', 'ok', 'provenance', 'streams']);
    expect(Object.keys(outcome.streams).sort()).toEqual([
      'broken', 'brokenOutput', 'faultExperiment', 'patchDiff', 'patchNote', 'patched', 'patchedOutput', 'recipe',
    ]);
    const { expectationSource, ...data } = outcome;
    for (const sentinel of PACK_SENTINELS) expect(deepContains(data, sentinel), sentinel).toBe(false);
    // The files that get played are the Ghost_Stream_Output: playlist, init segment, media segments.
    const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
    for (const stream of [outcome.streams.broken, outcome.streams.patched!]) {
      for (const [path, bytes] of stream.vfs) {
        expect(path.startsWith(`recipient-${stream.side}/`), path).toBe(true);
        expect(path, path).not.toMatch(/sender|expectation|report|launcher|manifest/);
        for (const sentinel of PACK_SENTINELS) expect(latin1(bytes), path).not.toContain(sentinel);
      }
    }
    expect(outcome.streams.recipe).toEqual(buildF1Recipe());
    // The expectation is reachable only through the producer, which the sealed holder calls.
    expect(typeof expectationSource).toBe('function');
    expect(jsonOf(expectationSource())).toContain(S.noteA);
  }, 30_000);

  it('22.1 the loaded data of a link is the recipe and a local regraft, with no expectation', async () => {
    const outcome = await loadRecipientEntry({ kind: 'hash', hash: F1_HASH }, { loadDonors });
    if (!outcome.ok) throw new Error(`load failed: ${JSON.stringify(outcome.error)}`);
    expect(Object.keys(outcome).sort()).toEqual(['entry', 'expectationSource', 'ok', 'provenance', 'streams']);
    expect(outcome.entry.source).toBe('hash');
    expect(outcome.streams.recipe).toEqual(decodeHash(F1_HASH));
    const regrafted = graftGhostStream(buildF1Recipe(), donors.byId['donor-video-2s']);
    if (isTypedError(regrafted)) throw new Error('graft failed');
    expect(new TextDecoder().decode(outcome.streams.broken.vfs.get('recipient-broken/index.m3u8'))).toBe(regrafted.playlistText);
    expect([...outcome.streams.broken.vfs.keys()].every((k) => k.startsWith('recipient-broken/'))).toBe(true);
    expect(jsonOf({ ...outcome, expectationSource: undefined })).not.toMatch(/structuralPredictions|senderObservations/);
  }, 30_000);

  it('22.1 no pack field is in props, state, DOM, or store at loading, replaying, running, and before the reveal; all appear only after it', async () => {
    const gate = deferred();
    const h = await mount({ pack: sentinelPack, loadDonors: () => gate.promise });
    // `extractPack` has already run once the donor load is awaited, so the expectation is held in memory here.
    await until(() => h.donorLoads.mock.calls.length === 1, 'the donor load');
    expect(stateOf(h)).toBe('loading');
    expectSealed(h, 'loading');

    await act(async () => gate.release());
    await until(() => stateOf(h) === 'replaying', 'replaying');
    expectSealed(h, 'replaying, not started');

    await start(h);
    expectSealed(h, 'replaying, running');

    await end(h, 'broken');
    expect(stateOf(h)).toBe('replaying');
    expectSealed(h, 'one side finished, just before the reveal');
    expect(vi.mocked(compare)).not.toHaveBeenCalled();

    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    // After the reveal: the notes are in the DOM, and every field is in React state (the revealed view).
    for (const sentinel of NOTE_SENTINELS) expect(text(h, 'reveal-notes')).toContain(sentinel);
    for (const sentinel of PACK_SENTINELS) expect(reactTreeContains(h.container, sentinel), sentinel).toBe(true);
    // The store and the collector never hold the expectation, not even afterwards.
    for (const sentinel of PACK_SENTINELS) {
      expect(deepContains(h.store.getState(), sentinel)).toBe(false);
      expect(deepContains(h.collector.records, sentinel)).toBe(false);
    }
    noNetwork();
  }, 30_000);

  it('22.1 the machine view at the revealing transition is still sealed, and the next view carries every field', async () => {
    const seen: Array<{ state: string; revealed: boolean; json: string }> = [];
    const produced = vi.fn();
    let machine!: BlindReplayMachine;
    machine = createBlindReplayMachine({
      load: async () => {
        const outcome = await loadRecipientEntry(
          { kind: 'zip', fileName: 'pack.zip', size: sentinelPack.length, read: () => Promise.resolve(sentinelPack) },
          { loadDonors },
        );
        if (!outcome.ok) return outcome;
        return {
          ...outcome,
          expectationSource: () => {
            produced(machine.getView().state, seen.length);
            return outcome.expectationSource();
          },
        };
      },
      startReplay: () => undefined,
    });
    machine.subscribe(() => {
      const view = machine.getView();
      seen.push({ state: view.state, revealed: view.revealed !== null, json: jsonOf(view) });
    });
    machine.start();
    await until(() => machine.getView().state === 'replaying', 'replaying');
    machine.beginReplay();
    machine.dispatch({ type: 'side-finished', side: 'broken', outcome: 'ended' });
    expect(produced).not.toHaveBeenCalled();
    machine.dispatch({ type: 'side-finished', side: 'patched', outcome: 'ended' });

    // The producer runs once, in `revealing`, and only after the view of that state was published.
    expect(produced).toHaveBeenCalledTimes(1);
    expect(produced.mock.calls[0]![0]).toBe('revealing');
    const atRevealing = seen.findIndex((v) => v.state === 'revealing' && !v.revealed);
    const afterReveal = seen.findIndex((v) => v.state === 'revealing' && v.revealed);
    expect(atRevealing).toBeGreaterThanOrEqual(0);
    expect(afterReveal).toBe(atRevealing + 1);
    expect(produced.mock.calls[0]![1]).toBe(afterReveal);
    for (const view of seen.slice(0, afterReveal)) {
      for (const sentinel of PACK_SENTINELS) expect(view.json, `${view.state}`).not.toContain(sentinel);
    }
    for (const sentinel of PACK_SENTINELS) expect(seen[afterReveal]!.json).toContain(sentinel);
    machine.dispose();
  }, 30_000);

  it('22.1 a link has no sentinel, and the texts derived from its recipe are not in the DOM before the reveal', async () => {
    // First run: read the expected texts that the reveal shows for this link.
    const first = await open({ hash: F1_HASH });
    await start(first);
    await end(first, 'broken');
    await end(first, 'patched');
    await until(() => stateOf(first) === 'compared', 'compared');
    const expectedTexts = [...first.container.querySelectorAll('[data-testid^="item-"]')].map((li) =>
      (li.querySelector('span.grid')?.firstElementChild?.textContent ?? '').replace(/^expected\s*/, '').trim(),
    );
    expect(expectedTexts.length).toBeGreaterThan(0);
    for (const t of expectedTexts) expect(t.length).toBeGreaterThan(8);
    await first.unmount();

    // Second run: none of those texts shows while loading, replaying, running, or with one side done.
    const gate = deferred();
    const h = await mount({ hash: F1_HASH, loadDonors: () => gate.promise });
    const hidden = (label: string): void => {
      for (const t of expectedTexts) {
        expect(h.container.textContent, `${label}: ${t}`).not.toContain(t);
        expect(reactTreeContains(h.container, t), `${label}: React ${t}`).toBe(false);
      }
    };
    hidden('loading');
    await act(async () => gate.release());
    await until(() => stateOf(h) === 'replaying', 'replaying');
    hidden('replaying');
    await start(h);
    hidden('running');
    await end(h, 'patched');
    hidden('one side finished');
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
describe('Requirement 22.1 — a link or ZIP that cannot be opened shows its typed error and starts nothing', () => {
  const recipeJson = canonicalRecipeJson(buildF1Recipe());
  const b64 = (s: string): string => toBase64Url(new TextEncoder().encode(s));
  type Reason = 'malformed' | 'truncated' | 'unknown-version';
  const CASES: ReadonlyArray<readonly [Reason, string, string]> = [
    ['malformed', 'not base64', '#r1.!!!not-base64!!!'],
    ['malformed', 'a payload that is not JSON', `#r1.${b64('this is not json')}`],
    ['malformed', 'JSON that is not a recipe', `#r1.${b64('{"a":1}')}`],
    ['malformed', 'a stray leading #', `#${F1_HASH}`],
    ['malformed', 'a stray # inside the payload', '#r1.abc#def'],
    ['malformed', 'a stray trailing #', `${F1_HASH}#`],
    ['truncated', 'a short code cut inside the preset id', '#p1.f1-tfdt'],
    ['truncated', 'a short code with nothing after the tag', '#p1.'],
    ['truncated', 'an empty self-contained payload', '#r1.'],
    ['truncated', 'a payload that ends mid-character', '#r1.abcde'],
    ['truncated', 'recipe JSON cut in half', `#r1.${b64(recipeJson.slice(0, recipeJson.length >> 1))}`],
    ['unknown-version', 'an unknown preset', '#p1.nope.0.0.0'],
    ['unknown-version', 'a known preset in an unknown version', '#p1.f1-tfdt-jump.9.9.9'],
    ['unknown-version', 'a recipe with schemaVersion 2', `#r1.${b64(JSON.stringify({ ...JSON.parse(recipeJson), schemaVersion: 2 }))}`],
  ];
  const TITLES: Readonly<Record<Reason, string>> = {
    malformed: 'Malformed link',
    truncated: 'Truncated link',
    'unknown-version': 'Unknown link version',
  };

  it.each(CASES)('22.1 %s: %s shows the typed error, creates no session, and uses no network', async (reason, _label, hash) => {
    const decoded = decodeHash(hash);
    expect(isTypedError(decoded) ? (decoded as { reason: string }).reason : 'decoded').toBe(reason);

    const h = await mount({ hash });
    await until(() => stateOf(h) === 'error', 'the error state');
    const error = must(h.container, 'recipient-error');
    expect(error.getAttribute('data-error-kind')).toBe('HashDecodeError');
    expect(text(h, 'recipient-error-title')).toBe(TITLES[reason]);
    expect(text(h, 'recipient-error-message')).toContain(`: ${reason} (`);
    expect(text(h, 'recipient-error-message')).toContain('Playback will not start');
    expect(stepStatuses(h)).toEqual(['failed', 'upcoming', 'upcoming', 'upcoming']);
    expect(q(h.container, 'start-replay')).toBeNull();
    expect(q(h.container, 'recipient-videos')).toBeNull();
    expect(q(h.container, 'reveal-panel')).toBeNull();
    expect(h.container.querySelectorAll('video')).toHaveLength(0);
    // Nothing was prepared: no donor load, no runtime load, no session, no telemetry, no network.
    expect(h.donorLoads).not.toHaveBeenCalled();
    expectNothingPlayed(h);
    noNetwork();
    // Settling does not start anything either.
    await settle();
    expect(stateOf(h)).toBe('error');
    expectNothingPlayed(h);
  });

  it.each([['an empty fragment', ''], ['a lone #', '#']])('22.1 %s opens no recipient session', async (_label, hash) => {
    window.location.hash = hash;
    const h = await mount();
    expect(must(h.container, 'mode-badge').getAttribute('data-mode')).toBe('sender');
    expect(q(h.container, 'recipient-shell')).toBeNull();
    expect(h.donorLoads).not.toHaveBeenCalled();
    expectNothingPlayed(h);
    noNetwork();
  });
});

// =============================================================================================
describe('Requirement 22.2 — the blind-replay state machine and its triggers', () => {
  it('22.2 the DOM state moves loading -> replaying -> revealing -> compared, and the stepper follows', async () => {
    const gate = deferred();
    let context: RevealedContext | null = null;
    // A handler that holds the Comparator back, so the `revealing` state is a render of its own.
    const h = await mount({
      hash: F1_HASH,
      loadDonors: () => gate.promise,
      onReplayFinished: (c) => {
        context = c;
      },
    });
    const shell = must(h.container, 'recipient-shell');
    const olds: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const r of records) if (r.oldValue !== null) olds.push(r.oldValue);
    });
    observer.observe(shell, { attributes: true, attributeFilter: ['data-state'], attributeOldValue: true });

    expect(stateOf(h)).toBe('loading');
    expect(stepStatuses(h)).toEqual(['current', 'upcoming', 'upcoming', 'upcoming']);
    await act(async () => gate.release());
    await until(() => stateOf(h) === 'replaying', 'replaying');
    expect(stepStatuses(h)).toEqual(['done', 'current', 'upcoming', 'upcoming']);

    await start(h);
    await end(h, 'broken');
    expect(stateOf(h)).toBe('replaying');
    expect(stepStatuses(h)).toEqual(['done', 'current', 'upcoming', 'upcoming']);
    await end(h, 'patched');
    expect(stateOf(h)).toBe('revealing');
    expect(stepStatuses(h)).toEqual(['done', 'done', 'current', 'upcoming']);
    expect(text(h, 'runtime-locked-note')).toContain('locked');
    expect(context).not.toBeNull();
    // The expectation is unsealed, and the Comparator has still not run.
    expect(vi.mocked(compare)).not.toHaveBeenCalled();

    await act(async () => context!.complete({ done: true }));
    expect(stateOf(h)).toBe('compared');
    expect(stepStatuses(h)).toEqual(['done', 'done', 'done', 'done']);
    await settle(0);
    observer.disconnect();
    const order = [...olds, 'compared'].filter((s, i, all) => all[i - 1] !== s);
    expect(order).toEqual(['loading', 'replaying', 'revealing', 'compared']);
  }, 30_000);

  describe('every illegal event is rejected in every state, with no change and no notification', () => {
    const forged: SenderExpectation = {
      schemaVersion: 1,
      structuralPredictions: [{ faultExperiment: 'F1', prediction: S.forged }],
      senderObservations: [],
    };
    const ev = {
      replayStarted: { type: 'replay-started' } as BlindReplayEvent,
      replayReset: { type: 'replay-reset' } as BlindReplayEvent,
      brokenEnded: { type: 'side-finished', side: 'broken', outcome: 'ended' } as BlindReplayEvent,
      patchedEnded: { type: 'side-finished', side: 'patched', outcome: 'ended' } as BlindReplayEvent,
      forgedReveal: { type: 'expectation-revealed', expectation: forged } as BlindReplayEvent,
      done: { type: 'comparison-done', comparison: { forged: true } } as BlindReplayEvent,
      failed: { type: 'failed', error: { kind: 'RecipientLoadFailure', message: 'x' } } as BlindReplayEvent,
    };

    function rejected(machine: BlindReplayMachine, event: BlindReplayEvent, from: string): void {
      const before = machine.getView();
      const listener = vi.fn();
      const off = machine.subscribe(listener);
      const result = machine.dispatch(event);
      off();
      if (result.ok) throw new Error(`"${event.type}" was accepted in "${from}"`);
      expect(result.error.kind).toBe('IllegalTransition');
      expect(result.error.from).toBe(from);
      expect(machine.getView(), `${event.type} in ${from}`).toBe(before);
      expect(listener).not.toHaveBeenCalled();
      expect(jsonOf(machine.getView())).not.toContain(S.forged);
    }

    it('22.2 loading, replaying (not started, started, one side done), revealing, compared', async () => {
      const outcome = await loadRecipientEntry({ kind: 'hash', hash: F1_HASH }, { loadDonors });
      if (!outcome.ok) throw new Error('load failed');
      const produce = vi.fn(() => encodeSenderExpectation({ faultExperiment: 'F1', predictions: [], notes: [] }));
      const stateAtProduce: string[] = [];
      const startReplay = vi.fn();
      let context: RevealedContext | null = null;
      const onReplayFinished = vi.fn((c: RevealedContext) => {
        context = c;
      });
      let machine!: BlindReplayMachine;
      machine = createBlindReplayMachine({
        load: () =>
          Promise.resolve({
            ...outcome,
            expectationSource: () => {
              stateAtProduce.push(machine.getView().state);
              return produce();
            },
          } as LoadOutcome),
        startReplay,
        onReplayFinished,
      });
      const visited: string[] = [machine.getView().state];
      machine.subscribe(() => {
        const state = machine.getView().state;
        if (visited[visited.length - 1] !== state) visited.push(state);
      });

      // loading
      expect(machine.getView().state).toBe('loading');
      for (const e of [ev.replayStarted, ev.replayReset, ev.brokenEnded, ev.forgedReveal, ev.done]) rejected(machine, e, 'loading');
      expect(machine.beginReplay().ok).toBe(false);
      expect(startReplay).not.toHaveBeenCalled();

      // replaying, not started
      machine.start();
      await until(() => machine.getView().state === 'replaying', 'replaying');
      for (const e of [ev.replayReset, ev.brokenEnded, ev.patchedEnded, ev.forgedReveal, ev.done]) rejected(machine, e, 'replaying');
      expect(startReplay).not.toHaveBeenCalled();
      expect(produce).not.toHaveBeenCalled();

      // replaying, started
      expect(machine.beginReplay().ok).toBe(true);
      expect(startReplay).toHaveBeenCalledTimes(1);
      for (const e of [ev.replayStarted, ev.forgedReveal, ev.done]) rejected(machine, e, 'replaying');
      expect(machine.beginReplay().ok).toBe(false);
      expect(startReplay).toHaveBeenCalledTimes(1);

      // replaying, one side done
      expect(machine.dispatch(ev.brokenEnded).ok).toBe(true);
      expect(machine.getView().state).toBe('replaying');
      for (const e of [ev.brokenEnded, ev.forgedReveal, ev.done]) rejected(machine, e, 'replaying');
      expect(produce).not.toHaveBeenCalled();
      expect(onReplayFinished).not.toHaveBeenCalled();

      // revealing: the producer ran once, in `revealing`, and the handler holds the Comparator back
      expect(machine.dispatch(ev.patchedEnded).ok).toBe(true);
      expect(machine.getView().state).toBe('revealing');
      expect(stateAtProduce).toEqual(['revealing']);
      expect(onReplayFinished).toHaveBeenCalledTimes(1);
      for (const e of [ev.replayStarted, ev.replayReset, ev.brokenEnded, ev.patchedEnded, ev.forgedReveal]) rejected(machine, e, 'revealing');
      expect(machine.resetReplay().ok).toBe(false);
      expect(machine.beginReplay().ok).toBe(false);
      expect(machine.getView().comparison).toBeNull();

      // compared: terminal
      context!.complete({ done: true });
      expect(machine.getView().state).toBe('compared');
      for (const e of [ev.failed, ev.replayStarted, ev.replayReset, ev.brokenEnded, ev.forgedReveal, ev.done]) rejected(machine, e, 'compared');
      expect(machine.resetReplay().ok).toBe(false);
      expect(machine.beginReplay().ok).toBe(false);

      expect(visited).toEqual(['loading', 'replaying', 'revealing', 'compared']);
      expect(startReplay).toHaveBeenCalledTimes(1);
      expect(produce).toHaveBeenCalledTimes(1);
      machine.dispose();
    }, 30_000);

    it('22.2 error is terminal, and nothing is played after a failed load', async () => {
      const startReplay = vi.fn();
      const machine = createBlindReplayMachine({
        load: () => loadRecipientEntry({ kind: 'hash', hash: '#r1.abcde' }, { loadDonors }),
        startReplay,
      });
      machine.start();
      await until(() => machine.getView().state === 'error', 'error');
      expect(machine.getView().failedAt).toBe('loading');
      for (const e of [ev.failed, ev.replayStarted, ev.replayReset, ev.brokenEnded, ev.forgedReveal, ev.done]) rejected(machine, e, 'error');
      expect(machine.beginReplay().ok).toBe(false);
      expect(startReplay).not.toHaveBeenCalled();
      machine.dispose();
    });
  });

  it.each(['hash', 'zip'] as const)('22.2 from a %s, the replay driver starts only after the Start gesture', async (source) => {
    const h = await open(source === 'hash' ? { hash: F1_HASH } : { pack: sentinelPack });
    // Waiting, switching the runtime, and re-rendering are not a gesture.
    await settle(120);
    await click(must(h.container, 'runtime-1.6.13'));
    await settle(60);
    expectNothingPlayed(h);
    expect(must(h.container, 'recipient-caption-broken').textContent).toContain('waiting to start');
    expect(must(h.container, 'recipient-caption-patched').textContent).toContain('waiting to start');

    await start(h);
    expect(h.loadRuntime).toHaveBeenCalledTimes(1);
    expect(h.loadRuntime).toHaveBeenCalledWith('1.6.13');
    expect(h.createSession).toHaveBeenCalledTimes(2);
    expect(q(h.container, 'start-replay')).toBeNull();
    // No second start exists, and no side finished by itself.
    await settle(60);
    expect(h.createSession).toHaveBeenCalledTimes(2);
    expect(stateOf(h)).toBe('replaying');
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    noNetwork();
  }, 30_000);

  it.each([
    ['broken then patched', ['broken', 'patched']],
    ['patched then broken', ['patched', 'broken']],
  ] as const)('22.2 the Comparator runs only after both replays finished: %s', async (_label, order) => {
    const snapshots: Side[][] = [];
    const h = await open({ hash: F1_HASH });
    compareProbe.onCall = () => snapshots.push([...h.finished].sort() as Side[]);
    await start(h);
    await end(h, order[0]);
    expect(stateOf(h)).toBe('replaying');
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    // The same side reporting again does not count as the other side.
    await end(h, order[0]);
    expect(stateOf(h)).toBe('replaying');
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    expect(q(h.container, 'reveal-panel')).toBeNull();

    await end(h, order[1]);
    await until(() => stateOf(h) === 'compared', 'compared');
    // One call for the broken run and one for the same expectation against the patched run.
    expect(vi.mocked(compare)).toHaveBeenCalledTimes(2);
    expect(snapshots).toEqual([['broken', 'patched'], ['broken', 'patched']]);
  }, 30_000);

  it('22.2 a side that failed counts as finished for that side only', async () => {
    const snapshots: Side[][] = [];
    const h = await open({ hash: F1_HASH });
    compareProbe.onCall = () => snapshots.push([...h.finished].sort() as Side[]);
    await start(h);
    await fatal(h, 'patched');
    expect(stateOf(h)).toBe('replaying');
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    await end(h, 'broken');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(snapshots[0]).toEqual(['broken', 'patched']);
  }, 30_000);
});

// =============================================================================================
describe('Requirement 22.4 — the Sender_Expectation is loaded and revealed only when both replays complete', () => {
  const ONE_SIDE_FIRST = [
    ['broken', 'ended'],
    ['patched', 'ended'],
    ['broken', 'fatal'],
    ['patched', 'fatal'],
  ] as const;

  it.each(ONE_SIDE_FIRST)('22.4 with %s finished (%s) and the other side still running, nothing is revealed', async (first, how) => {
    const second: Side = first === 'broken' ? 'patched' : 'broken';
    const h = await open({ pack: sentinelPack });
    await start(h);
    await finish(h, first, how);

    expect(stateOf(h)).toBe('replaying');
    expect(stepStatuses(h)).toEqual(['done', 'current', 'upcoming', 'upcoming']);
    for (const id of ['reveal-panel', 'reveal-pending', 'reveal-comparing', 'reveal-notes', 'reveal-verdict', 'reveal-origin', 'runtime-locked-note']) {
      expect(q(h.container, id), id).toBeNull();
    }
    expect(must(h.container, 'recipient-caption-' + first).textContent).toContain(how === 'ended' ? 'ended' : 'could not play');
    expect(must(h.container, 'recipient-caption-' + second).textContent).toContain('not finished');
    expectSealed(h, `${first} ${how}, ${second} running`);
    expect(vi.mocked(compare)).not.toHaveBeenCalled();

    await finish(h, second, 'ended');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(must(h.container, 'reveal-panel').getAttribute('data-state')).toBe('compared');
    expect(text(h, 'reveal-origin')).toContain('Expectation stored in the received pack');
    for (const sentinel of NOTE_SENTINELS) expect(text(h, 'reveal-notes')).toContain(sentinel);
    expect(stepStatuses(h)).toEqual(['done', 'done', 'done', 'done']);
  }, 30_000);

  it('22.4 an F2 missing-segment link has one side to play, and the reveal follows that side alone', async () => {
    const h = await open({ hash: F2_MISSING_HASH });
    await start(h, 1);
    expect(h.sessions).toHaveLength(1);
    expect(q(h.container, 'reveal-panel')).toBeNull();
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    await end(h, 'broken');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(q(h.container, 'reveal-panel')).not.toBeNull();
    expect(vi.mocked(compare)).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('22.4 an expectation that does not validate fails the reveal and is not echoed into the DOM', async () => {
    const h = await open({ pack: invalidPack });
    await start(h);
    await end(h, 'broken');
    await end(h, 'patched');
    await until(() => stateOf(h) === 'error', 'error');
    const error = must(h.container, 'recipient-error');
    expect(error.getAttribute('data-error-kind')).toBe('RecipientLoadFailure');
    expect(text(h, 'recipient-error-message')).toContain('The sender expectation is not valid');
    expect(must(h.container, 'step-revealing').getAttribute('data-status')).toBe('failed');
    expect(q(h.container, 'reveal-panel')).toBeNull();
    expect(h.container.innerHTML).not.toContain(S.invalid);
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
  }, 30_000);
});

// =============================================================================================
describe('Requirement 22.7 — the single-variable Candidate_Patch diff is shown next to the measured difference after both replays', () => {
  const DIFF_IDS = ['patch-diff', 'patch-diff-field', 'patch-diff-before', 'patch-diff-after', 'patch-diff-none', 'measured-difference', 'reveal-patch-row'];

  it.each([
    ['F1 link', (): MountOptions => ({ hash: F1_HASH }), F1_HASH],
    ['F2 phantom-gap link', (): MountOptions => ({ hash: F2_PHANTOM_HASH }), F2_PHANTOM_HASH],
    // The pack is built in `beforeAll`, so it is read lazily.
    ['F1 ZIP', (): MountOptions => ({ pack: sentinelPack }), F1_HASH],
  ] as const)('22.7 %s: the diff equals the Core patch diff and sits in one row with the measured difference', async (_label, entryOf, hashOfRecipe) => {
    const diff = coreDiffOf(hashOfRecipe);
    const h = await open(entryOf());
    await start(h);
    for (const id of DIFF_IDS) expect(q(h.container, id), `running: ${id}`).toBeNull();
    await end(h, 'broken');
    for (const id of DIFF_IDS) expect(q(h.container, id), `one side done: ${id}`).toBeNull();
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');

    const row = must(h.container, 'reveal-patch-row');
    const card = must(h.container, 'patch-diff');
    const measured = must(h.container, 'measured-difference');
    expect(row.contains(card) && row.contains(measured)).toBe(true);
    expect(card.compareDocumentPosition(measured) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // One changed field, with Core's values.
    expect(h.container.querySelectorAll('[data-testid="patch-diff-field"]')).toHaveLength(1);
    expect(text(h, 'patch-diff-field')).toBe(diff.field);
    expect(text(h, 'patch-diff-before')).toBe(`− ${diffValueText(diff.before)}`);
    expect(text(h, 'patch-diff-after')).toBe(`+ ${diffValueText(diff.after)}`);
    expect(q(h.container, 'patch-diff-none')).toBeNull();
    expect(text(h, 'measured-difference-holes').length).toBeGreaterThan(0);
    expect(must(h.container, 'measured-difference').getAttribute('data-kind')).not.toBe('no-patched-run');
    noNetwork();
  }, 30_000);

  it.each([
    ['broken', 'ended'],
    ['patched', 'ended'],
    ['broken', 'fatal'],
    ['patched', 'fatal'],
  ] as const)('22.7 with %s finished (%s) and the other side still running, neither the diff nor the measured difference shows', async (first, how) => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    await finish(h, first, how);
    expect(stateOf(h)).toBe('replaying');
    for (const id of DIFF_IDS) expect(q(h.container, id), id).toBeNull();
    expect(q(h.container, 'reveal-panel')).toBeNull();
    expect(h.container.textContent).not.toContain('Candidate_Patch (single variable)');

    await finish(h, first === 'broken' ? 'patched' : 'broken', 'ended');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(text(h, 'patch-diff-field')).toBe(coreDiffOf(F1_HASH).field);
    expect(must(h.container, 'reveal-patch-row').contains(must(h.container, 'measured-difference'))).toBe(true);
  }, 30_000);

  it('22.7 an F2 missing-segment link has no patch: the note shows early, the diff area only after the broken run, and says none applies', async () => {
    const outcome = await loadRecipientEntry({ kind: 'hash', hash: F2_MISSING_HASH }, { loadDonors });
    if (!outcome.ok) throw new Error('load failed');
    const note = outcome.streams.patchNote!;
    expect(note.length).toBeGreaterThan(0);
    expect(outcome.streams.patchDiff).toBeNull();

    const h = await open({ hash: F2_MISSING_HASH });
    // Known from the start: the replay will have no patched side.
    expect(text(h, 'patch-note')).toContain(note);
    await start(h, 1);
    expect(h.sessions).toHaveLength(1);
    for (const id of DIFF_IDS) expect(q(h.container, id), `running: ${id}`).toBeNull();
    expect(h.container.querySelectorAll('video')).toHaveLength(2);
    expect(must(h.container, 'recipient-caption-patched').textContent).toContain('no stream');

    await end(h, 'broken');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(text(h, 'patch-diff-none')).toContain('No Candidate_Patch applies');
    expect(text(h, 'patch-diff-none')).toContain(note);
    for (const id of ['patch-diff-field', 'patch-diff-before', 'patch-diff-after']) expect(q(h.container, id), id).toBeNull();
    expect(must(h.container, 'measured-difference').getAttribute('data-kind')).toBe('no-patched-run');
    expect(must(h.container, 'reveal-patch-row').contains(must(h.container, 'patch-diff'))).toBe(true);
    expect(must(h.container, 'reveal-patch-row').contains(must(h.container, 'measured-difference'))).toBe(true);
    expect(h.collector.recordsFor('recipient-patched')).toHaveLength(0);
    expect(vi.mocked(compare)).toHaveBeenCalledTimes(1);
  }, 30_000);
});

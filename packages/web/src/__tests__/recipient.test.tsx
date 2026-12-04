/**
 * Recipient entry and blind-replay state machine tests (task 17.1; Requirements 22.1, 22.2, 15.6,
 * 16.6; Architecture Invariants 2 and 4).
 *
 * Real parts: Core `decodeHash`, `extractPack`, `buildPack`, `graftGhostStream`, `verifyProvenance`,
 * the bundled donors, the React shell, the machine, and the sealed holder. The replay driver is a
 * recording stub, because actual playback is task 17.2.
 *
 * Sentinels: the pack's sender expectation carries unique strings. Before the reveal, they must not
 * appear in the DOM, in React props or hook state (a walk of the fiber tree), in the store, or in a
 * JSON snapshot of the machine view.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync } from 'fflate';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import {
  applyCandidatePatch,
  buildF1Recipe,
  buildPack,
  graftGhostStream,
  isTypedError,
  verifyProvenance,
} from '@ghost-stream/core';
import type { SenderExpectation } from '@ghost-stream/core';
import { loadDonorTemplates } from '../app-data';
import type { DonorTemplates } from '../app-data';
import {
  BLIND_REPLAY_TRANSITIONS,
  INITIAL_VIEW,
  RECIPIENT_BROKEN_PLAYER_ID,
  RECIPIENT_PATCHED_PLAYER_ID,
  SEALED_NOTICE,
  canTransition,
  createBlindReplayMachine,
  createSealedExpectation,
  loadRecipientEntry,
  reduceBlindReplay,
} from '../recipient';
import type { BlindReplayEvent, BlindReplayMachine, LoadOutcome, MachineView, RecipientOptions } from '../recipient';
import { createWorkbenchStore, AppShell } from '../ui';
import type { AppShellProps } from '../ui/app-shell';
import type { InitialStateLoader, WorkbenchStore } from '../ui';
import type { PerformanceSource } from '../telemetry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SENTINEL_PREDICTION = 'SENTINEL-PREDICTION-7f3a91c2';
const SENTINEL_OBSERVATION = 'SENTINEL-OBSERVATION-b81d04e6';
const SENTINELS = [SENTINEL_PREDICTION, SENTINEL_OBSERVATION];

const pendingLoader: InitialStateLoader = () => new Promise(() => undefined);
const emptySource: PerformanceSource = { getEntries: () => [] };

// ---------------------------------------------------------------------------------------------
// Fixtures

let donors: DonorTemplates;
let goodPack: Uint8Array;

const SENDER: SenderExpectation = {
  schemaVersion: 1,
  structuralPredictions: [{ faultExperiment: 'F1', prediction: SENTINEL_PREDICTION }],
  senderObservations: [{ evidenceLayer: 'player', record: { note: SENTINEL_OBSERVATION } }],
};

function buildF1Pack(senderExpectation: SenderExpectation = SENDER): Uint8Array {
  const recipe = buildF1Recipe();
  const donor = donors.byId['donor-video-2s'];
  const broken = graftGhostStream(recipe, donor);
  if (isTypedError(broken)) throw new Error(`graft failed: ${JSON.stringify(broken)}`);
  const patched = applyCandidatePatch(broken, 'F1');
  if (isTypedError(patched)) throw new Error('patch failed');
  const report = verifyProvenance(broken, recipe, donor);
  const zip = buildPack({ recipe, broken, patched: patched.output, report, senderExpectation });
  if (isTypedError(zip)) throw new Error(`buildPack failed: ${JSON.stringify(zip)}`);
  return zip;
}

beforeAll(async () => {
  const loaded = await loadDonorTemplates();
  if (isTypedError(loaded)) throw new Error(`donors failed: ${JSON.stringify(loaded)}`);
  donors = loaded as DonorTemplates;
  goodPack = buildF1Pack();
}, 60_000);

const loadDonors = (): Promise<DonorTemplates> => Promise.resolve(donors);

// ---------------------------------------------------------------------------------------------
// Mounting

interface Mounted {
  readonly container: HTMLElement;
  readonly store: WorkbenchStore;
  readonly root: Root;
}
const mounted: Mounted[] = [];

async function mount(options: { store?: WorkbenchStore; recipient?: AppShellProps['recipient'] } = {}): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const store = options.store ?? createWorkbenchStore();
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AppShell
        store={store}
        loadInitialState={pendingLoader}
        performanceSource={emptySource}
        origin="http://localhost:3000"
        recipient={{ loadDonors, ...options.recipient }}
      />,
    );
  });
  const result = { container, store, root };
  mounted.push(result);
  return result;
}

const q = (c: HTMLElement, id: string): HTMLElement | null => c.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must(c: HTMLElement, id: string): HTMLElement {
  const el = q(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}

/** Lets real asynchronous work (donor load, graft, verification) finish inside `act`. */
async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}

const stateOf = (c: HTMLElement): string | null => q(c, 'recipient-shell')?.getAttribute('data-state') ?? null;

function packStore(bytes: Uint8Array, name = 'pack.zip'): WorkbenchStore {
  return createWorkbenchStore({ packFile: new File([bytes as BlobPart], name, { type: 'application/zip' }) });
}

/** Stub driver: records that it ran and keeps the context so a test can finish the sides. */
function recordingDriver() {
  const contexts: Array<Parameters<NonNullable<RecipientOptions['replayDriver']>>[0]> = [];
  const driver = vi.fn((context: (typeof contexts)[number]) => {
    contexts.push(context);
  });
  return { driver, contexts };
}

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.location.hash = '';
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  xhrSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
});

afterEach(async () => {
  for (const m of mounted.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  window.location.hash = '';
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------
// Sentinel probes

type FiberLike = {
  stateNode?: { current?: FiberLike } | null;
  child: FiberLike | null;
  sibling: FiberLike | null;
  memoizedProps: unknown;
  memoizedState: unknown;
};

/** Walks a value and reports whether any string inside it contains `needle`. Skips functions and DOM nodes. */
function deepContains(value: unknown, needle: string, seen = new WeakSet<object>(), depth = 0): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (value === null || typeof value !== 'object' || depth > 40) return false;
  if (typeof Node !== 'undefined' && value instanceof Node) return false;
  if (ArrayBuffer.isView(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Map) {
    return [...value].some(([k, v]) => deepContains(k, needle, seen, depth + 1) || deepContains(v, needle, seen, depth + 1));
  }
  if (value instanceof Set) return [...value].some((v) => deepContains(v, needle, seen, depth + 1));
  return Reflect.ownKeys(value).some((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && 'value' in descriptor && deepContains(descriptor.value, needle, seen, depth + 1);
  });
}

/**
 * True when any React prop or hook state in the mounted tree contains `needle`. Each scan starts with
 * a fresh visited set, so an object met first on a truncated path is never skipped later.
 */
function reactTreeContains(container: HTMLElement, needle: string): boolean {
  const key = Object.keys(container).find((k) => k.startsWith('__reactContainer$'));
  if (key === undefined) throw new Error('the React root fiber was not found');
  // The container key may point at the alternate root, so start from the FiberRoot's current tree.
  const hostRoot = (container as unknown as Record<string, FiberLike>)[key]!;
  const root = hostRoot.stateNode?.current ?? hostRoot;
  const stack: FiberLike[] = [root];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    if (deepContains(fiber.memoizedProps, needle, new WeakSet())) return true;
    // Hook state is a linked list of `{ memoizedState, next }`.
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
  JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? `bytes:${v.length}` : v));

// ---------------------------------------------------------------------------------------------
// Entry: hash

describe('hash entry errors', () => {
  const HASHES: ReadonlyArray<readonly [string, string]> = [
    ['malformed', '#r1.!!!not-base64!!!'],
    ['truncated', '#r1.abcde'],
    ['unknown-version', '#p1.nope.0.0.0'],
  ];

  for (const [reason, hash] of HASHES) {
    it(`a ${reason} hash shows the typed error and starts no playback`, async () => {
      const createSession = vi.fn();
      const donorSpy = vi.fn(loadDonors);
      const { driver } = recordingDriver();
      window.location.hash = hash;
      const { container } = await mount({ recipient: { loadDonors: donorSpy, replayDriver: driver } });
      await until(() => stateOf(container) === 'error', 'the error state');

      const error = must(container, 'recipient-error');
      expect(error.getAttribute('data-error-kind')).toBe('HashDecodeError');
      expect(must(container, 'recipient-error-message').textContent).toContain(reason);
      expect(must(container, 'recipient-error-message').textContent).toContain('Playback will not start');
      expect(must(container, 'step-loading').getAttribute('data-status')).toBe('failed');
      expect(q(container, 'recipient-videos')).toBeNull();
      expect(q(container, 'start-replay')).toBeNull();
      expect(driver).not.toHaveBeenCalled();
      expect(createSession).not.toHaveBeenCalled();
      expect(donorSpy).not.toHaveBeenCalled();
      expect(container.querySelectorAll('video')).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrSpy).not.toHaveBeenCalled();
    });
  }

  it('the decode reasons of the fixtures are the three typed reasons', async () => {
    const { decodeHash } = await import('@ghost-stream/core');
    const reasons = HASHES.map(([, hash]) => {
      const decoded = decodeHash(hash);
      return isTypedError(decoded) ? (decoded as { reason: string }).reason : 'ok';
    });
    expect(reasons).toEqual(['malformed', 'truncated', 'unknown-version']);
  });

  it('a preset hash regrafts locally, verifies, and reaches replaying with the donor mdat hashes', async () => {
    // Hold the donor load so the `loading` state is observable.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const donorSpy = vi.fn(async () => {
      await gate;
      return donors;
    });
    window.location.hash = '#p1.f1-tfdt-jump.1.0.0';
    const { container } = await mount({ recipient: { loadDonors: donorSpy } });
    expect(stateOf(container)).toBe('loading');
    expect(must(container, 'step-loading').getAttribute('aria-current')).toBe('step');
    expect(must(container, 'provenance-status').textContent).toContain('Verifying');
    expect(q(container, 'recipient-videos')).toBeNull();
    expect(must(container, 'sealed-notice').textContent).toContain(SEALED_NOTICE);
    await act(async () => release());
    await until(() => stateOf(container) === 'replaying', 'replaying');

    expect(donorSpy).toHaveBeenCalledTimes(1);
    expect(must(container, 'provenance-overall').textContent).toBe('pass');
    expect(must(container, 'recipient-entry').textContent).toContain('F1');
    expect(must(container, 'provenance-panel').textContent).toContain('regrafted here');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  }, 30_000);

  it('the regrafted output of a preset hash has mdat hashes equal to the donor manifest', async () => {
    const outcome = await loadRecipientEntry({ kind: 'hash', hash: '#p1.f1-tfdt-jump.1.0.0' }, { loadDonors });
    if (!outcome.ok) throw new Error(`load failed: ${JSON.stringify(outcome.error)}`);
    const recipe = outcome.streams.recipe;
    const donor = donors.byId[recipe.donorId as 'donor-video-2s'];
    const report = verifyProvenance(outcome.streams.brokenOutput, recipe, donor);
    const rows = report.checks.filter((c) => c.check === 'mdat-sha256');
    expect(rows).toHaveLength(recipe.segments.length);
    expect(rows.every((r) => r.pass)).toBe(true);
    expect(report.overall).toBe('pass');
    expect(outcome.provenance.overall).toBe('pass');
    expect(outcome.provenance.source).toBe('regenerated-locally');
    // The two streams live in separate maps with their own playlist.
    expect(outcome.streams.patched).not.toBeNull();
    expect(outcome.streams.broken.vfs).not.toBe(outcome.streams.patched!.vfs);
    expect(outcome.streams.broken.playerId).toBe(RECIPIENT_BROKEN_PLAYER_ID);
    expect(outcome.streams.patched!.playerId).toBe(RECIPIENT_PATCHED_PLAYER_ID);
    expect(outcome.streams.patchDiff).not.toBeNull();
  });

  it('an F2 missing-segment link has no Candidate_Patch, so the patched side is skipped with a note', async () => {
    const outcome = await loadRecipientEntry({ kind: 'hash', hash: '#p1.f2-missing-segment.1.0.0' }, { loadDonors });
    if (!outcome.ok) throw new Error(`load failed: ${JSON.stringify(outcome.error)}`);
    expect(outcome.streams.patched).toBeNull();
    expect(outcome.streams.patchNote).not.toBeNull();
    expect(outcome.provenance.patchedSide).toBe('not-applicable');
  });
});

// ---------------------------------------------------------------------------------------------
// Entry: ZIP

describe('ZIP entry', () => {
  it('extracts a good pack, reaches replaying, and shows a passing Media Provenance Report', async () => {
    const { driver } = recordingDriver();
    const { container, store } = await mount({ store: packStore(goodPack), recipient: { replayDriver: driver } });
    expect(must(container, 'recipient-shell').getAttribute('data-source')).toBe('zip');
    expect(must(container, 'recipient-detail').textContent).toContain('pack.zip');
    await until(() => stateOf(container) === 'replaying', 'replaying');

    expect(store.getState().packFile?.name).toBe('pack.zip');
    expect(must(container, 'provenance-overall').textContent).toBe('pass');
    expect(must(container, 'provenance-panel').getAttribute('data-overall')).toBe('pass');
    expect(must(container, 'provenance-panel').textContent).toContain('Media Provenance Report');
    expect(must(container, 'provenance-panel').textContent).toContain('received files');
    expect(must(container, 'provenance-patched').textContent).toContain('equals the single-variable Candidate_Patch');
    expect(must(container, 'recipient-shell').textContent?.toLowerCase()).not.toContain('cryptographic proof');
    // Two real player elements, a runtime switcher, and the sealed notice.
    expect(must(container, 'recipient-video-broken').tagName).toBe('VIDEO');
    expect(must(container, 'recipient-video-patched').tagName).toBe('VIDEO');
    expect(q(container, 'runtime-switcher')).not.toBeNull();
    expect(must(container, 'sealed-notice').textContent).toContain(SEALED_NOTICE);
    expect(must(container, 'step-replaying').getAttribute('aria-current')).toBe('step');
    expect(must(container, 'step-loading').getAttribute('data-status')).toBe('done');
    // Loading does not start playback: the driver runs only after the recipient presses Start.
    expect(driver).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  }, 30_000);

  it('a ZIP with a non-allowlisted entry shows a PackAllowlistError naming the entry and plays nothing', async () => {
    const entries = unzipSync(goodPack);
    entries['customer-cdn-urls.txt'] = new TextEncoder().encode('https://cdn.example.test/private.m3u8');
    const tampered = zipSync(entries);
    const donorSpy = vi.fn(loadDonors);
    const { driver } = recordingDriver();
    const { container } = await mount({ store: packStore(tampered), recipient: { loadDonors: donorSpy, replayDriver: driver } });
    await until(() => stateOf(container) === 'error', 'the error state');

    const error = must(container, 'recipient-error');
    expect(error.getAttribute('data-error-kind')).toBe('PackAllowlistError');
    expect(must(container, 'recipient-error-entry').textContent).toContain('customer-cdn-urls.txt');
    expect(must(container, 'recipient-error-message').textContent).toContain('customer-cdn-urls.txt');
    expect(q(container, 'recipient-videos')).toBeNull();
    expect(container.querySelectorAll('video')).toHaveLength(0);
    expect(driver).not.toHaveBeenCalled();
    expect(donorSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
    // Nothing of the rejected pack leaks into the DOM beyond the entry name.
    expect(container.innerHTML).not.toContain('cdn.example.test');
  });

  it('a file that is not a ZIP shows a typed pack error and plays nothing', async () => {
    const { driver } = recordingDriver();
    const { container } = await mount({ store: packStore(new Uint8Array([0x50, 0x4b, 3, 4])), recipient: { replayDriver: driver } });
    await until(() => stateOf(container) === 'error', 'the error state');
    expect(must(container, 'recipient-error').getAttribute('data-error-kind')).toBe('PackAllowlistError');
    expect(driver).not.toHaveBeenCalled();
    expect(container.querySelectorAll('video')).toHaveLength(0);
  });

  it('an unreadable file shows PackReadError and plays nothing', async () => {
    const { driver } = recordingDriver();
    const { container } = await mount({
      store: packStore(goodPack),
      recipient: { replayDriver: driver, readPack: () => Promise.reject(new Error('disk read failed')) },
    });
    await until(() => stateOf(container) === 'error', 'the error state');
    expect(must(container, 'recipient-error').getAttribute('data-error-kind')).toBe('PackReadError');
    expect(driver).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Sealed expectation

describe('the Sender_Expectation stays sealed until the reveal', () => {
  it('no sentinel is in the DOM, React props, hook state, or the store before the reveal', async () => {
    const { driver } = recordingDriver();
    const { container, store } = await mount({ store: packStore(goodPack), recipient: { replayDriver: driver } });
    await until(() => stateOf(container) === 'replaying', 'replaying');
    // Start the replay too, so the check covers the running phase.
    await act(async () => {
      must(container, 'start-replay').click();
    });
    expect(driver).toHaveBeenCalledTimes(1);
    expect(must(container, 'step-replaying').getAttribute('aria-current')).toBe('step');

    for (const sentinel of SENTINELS) {
      expect(container.innerHTML).not.toContain(sentinel);
      expect(document.body.innerHTML).not.toContain(sentinel);
      expect(container.textContent).not.toContain(sentinel);
      expect(reactTreeContains(container, sentinel)).toBe(false);
      expect(jsonOf(store.getState())).not.toContain(sentinel);
    }
    // The driver context is what a replay driver can see. It has no expectation either.
    const context = driver.mock.calls[0]![0];
    for (const sentinel of SENTINELS) expect(jsonOf({ ...context, collector: null })).not.toContain(sentinel);
  }, 30_000);

  it('the probe can see the sentinel once the expectation is revealed (positive control)', async () => {
    const { driver, contexts } = recordingDriver();
    const onReplayFinished = vi.fn();
    const { container } = await mount({
      store: packStore(goodPack),
      recipient: { replayDriver: driver, onReplayFinished },
    });
    await until(() => stateOf(container) === 'replaying', 'replaying');
    await act(async () => {
      must(container, 'start-replay').click();
    });
    expect(reactTreeContains(container, SENTINEL_PREDICTION)).toBe(false);

    await act(async () => {
      contexts[0]!.reportFinished('broken', 'ended');
    });
    // One side is not enough.
    expect(stateOf(container)).toBe('replaying');
    expect(onReplayFinished).not.toHaveBeenCalled();
    expect(reactTreeContains(container, SENTINEL_PREDICTION)).toBe(false);

    await act(async () => {
      contexts[0]!.reportFinished('patched', 'ended');
    });
    expect(stateOf(container)).toBe('revealing');
    expect(onReplayFinished).toHaveBeenCalledTimes(1);
    const revealed = onReplayFinished.mock.calls[0]![0] as { expectation: SenderExpectation };
    expect(revealed.expectation.structuralPredictions[0]!.prediction).toBe(SENTINEL_PREDICTION);
    // Now the value is in React state, and the probe finds it.
    expect(reactTreeContains(container, 'donor-video-2s')).toBe(true);
    expect(reactTreeContains(container, SENTINEL_PREDICTION)).toBe(true);
    expect(must(container, 'step-revealing').getAttribute('aria-current')).toBe('step');
  }, 30_000);

  it('the machine view and the machine object hold no expectation before revealing', async () => {
    const machine = machineFor({ kind: 'zip', fileName: 'pack.zip', size: goodPack.length, read: () => Promise.resolve(goodPack) });
    machine.start();
    await until(() => machine.getView().state === 'replaying', 'replaying');
    for (const sentinel of SENTINELS) {
      expect(jsonOf(machine.getView())).not.toContain(sentinel);
      expect(deepContains(machine, sentinel)).toBe(false);
      expect(deepContains(machine.getView(), sentinel)).toBe(false);
    }
    expect(machine.getView().revealed).toBeNull();
    machine.dispose();
  }, 30_000);

  it('reveal() refuses outside revealing and never calls the producer', () => {
    let state: 'loading' | 'replaying' | 'revealing' | 'compared' | 'error' = 'loading';
    const produce = vi.fn(() => SENDER);
    const sealed = createSealedExpectation(produce, () => state);
    for (const s of ['loading', 'replaying', 'compared', 'error'] as const) {
      state = s;
      expect(sealed.reveal()).toEqual({ kind: 'ExpectationSealed', state: s });
    }
    expect(produce).not.toHaveBeenCalled();
    state = 'revealing';
    expect(sealed.reveal()).toBe(SENDER);
    expect(produce).toHaveBeenCalledTimes(1);
    // A producer that throws is a typed error, not an exception.
    const broken = createSealedExpectation(() => {
      throw new Error('cannot build');
    }, () => 'revealing');
    expect(broken.reveal()).toEqual({ kind: 'ExpectationUnavailable', message: 'cannot build' });
  });

  it('a link entry unseals the structural prediction derived from the recipe, only at the reveal', async () => {
    const machine = machineFor({ kind: 'hash', hash: '#p1.f1-tfdt-jump.1.0.0' }, { withDriver: true });
    machine.start();
    await until(() => machine.getView().state === 'replaying', 'replaying');
    expect(machine.getView().revealed).toBeNull();
    machine.beginReplay();
    machine.dispatch({ type: 'side-finished', side: 'broken', outcome: 'ended' });
    machine.dispatch({ type: 'side-finished', side: 'patched', outcome: 'ended' });
    const view = machine.getView();
    expect(view.state).toBe('revealing');
    expect(view.revealed?.structuralPredictions[0]?.faultExperiment).toBe('F1');
    expect(view.revealed?.senderObservations).toEqual([]);
    machine.dispose();
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// State machine

/** Builds a machine over the real loader. A stub driver is attached when asked. */
function machineFor(
  entry: Parameters<typeof loadRecipientEntry>[0],
  options: { withDriver?: boolean } = {},
): BlindReplayMachine {
  return createBlindReplayMachine({
    load: () => loadRecipientEntry(entry, { loadDonors }),
    ...(options.withDriver === true ? { startReplay: () => undefined } : {}),
  });
}

describe('machine ordering', () => {
  const STATES = ['loading', 'replaying', 'revealing', 'compared', 'error'] as const;

  it('exports the transition table: loading -> replaying -> revealing -> compared only', () => {
    expect(BLIND_REPLAY_TRANSITIONS).toEqual({
      loading: ['replaying', 'error'],
      replaying: ['revealing', 'error'],
      revealing: ['compared', 'error'],
      compared: [],
      error: [],
    });
    const allowed = new Set(['loading>replaying', 'replaying>revealing', 'revealing>compared', 'loading>error', 'replaying>error', 'revealing>error']);
    for (const from of STATES) {
      for (const to of STATES) expect(canTransition(from, to)).toBe(allowed.has(`${from}>${to}`));
    }
  });

  const loaded = async (): Promise<Extract<LoadOutcome, { ok: true }>> => {
    const outcome = await loadRecipientEntry({ kind: 'hash', hash: '#p1.f1-tfdt-jump.1.0.0' }, { loadDonors });
    if (!outcome.ok) throw new Error('load failed');
    return outcome;
  };

  it('the reducer walks the four states in order and rejects every out-of-order event', async () => {
    const outcome = await loaded();
    const loadedEvent: BlindReplayEvent = { type: 'loaded', entry: outcome.entry, streams: outcome.streams, provenance: outcome.provenance };
    const revealed: BlindReplayEvent = { type: 'expectation-revealed', expectation: SENDER };
    const sideBroken: BlindReplayEvent = { type: 'side-finished', side: 'broken', outcome: 'ended' };
    const sidePatched: BlindReplayEvent = { type: 'side-finished', side: 'patched', outcome: 'ended' };
    const failed: BlindReplayEvent = { type: 'failed', error: { kind: 'RecipientLoadFailure', message: 'x' } };
    const step = (view: MachineView, event: BlindReplayEvent): MachineView => {
      const result = reduceBlindReplay(view, event);
      if (!result.ok) throw new Error(`unexpected rejection: ${result.error.message}`);
      return result.view;
    };
    const reject = (view: MachineView, event: BlindReplayEvent): void => {
      const result = reduceBlindReplay(view, event);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe('IllegalTransition');
        expect(result.error.from).toBe(view.state);
      }
    };

    // loading: nothing but `loaded` or `failed` is legal.
    expect(INITIAL_VIEW.state).toBe('loading');
    for (const event of [{ type: 'replay-started' }, sideBroken, revealed, { type: 'comparison-done', comparison: {} }] as const) {
      reject(INITIAL_VIEW, event);
    }
    const replaying = step(INITIAL_VIEW, loadedEvent);
    expect(replaying.state).toBe('replaying');
    expect(replaying.revealed).toBeNull();

    // replaying: a side cannot finish before the replay starts, the expectation cannot be revealed.
    reject(replaying, loadedEvent);
    reject(replaying, sideBroken);
    reject(replaying, revealed);
    reject(replaying, { type: 'comparison-done', comparison: {} });
    const started = step(replaying, { type: 'replay-started' });
    reject(started, { type: 'replay-started' });
    const oneSide = step(started, sideBroken);
    expect(oneSide.state).toBe('replaying');
    reject(oneSide, sideBroken);
    reject(oneSide, revealed);
    const revealing = step(oneSide, sidePatched);
    expect(revealing.state).toBe('revealing');
    expect(revealing.revealed).toBeNull();

    // revealing: the comparison needs the revealed expectation first.
    reject(revealing, { type: 'comparison-done', comparison: {} });
    reject(revealing, sidePatched);
    reject(revealing, { type: 'replay-started' });
    const unsealed = step(revealing, revealed);
    reject(unsealed, revealed);
    const compared = step(unsealed, { type: 'comparison-done', comparison: { ok: true } });
    expect(compared.state).toBe('compared');

    // compared and error are terminal.
    for (const event of [loadedEvent, failed, revealed, sideBroken, { type: 'replay-started' }] as const) reject(compared, event);
    const errored = step(INITIAL_VIEW, failed);
    expect(errored.state).toBe('error');
    expect(errored.failedAt).toBe('loading');
    for (const event of [loadedEvent, failed, revealed, { type: 'replay-started' }] as const) reject(errored, event);
  }, 30_000);

  it('a stream-less patched side starts skipped, so one finished side reveals', async () => {
    const outcome = await loadRecipientEntry({ kind: 'hash', hash: '#p1.f2-missing-segment.1.0.0' }, { loadDonors });
    if (!outcome.ok) throw new Error('load failed');
    const machine = createBlindReplayMachine({ load: () => Promise.resolve(outcome), startReplay: () => undefined });
    machine.start();
    await until(() => machine.getView().state === 'replaying', 'replaying');
    expect(machine.getView().replay.patched).toBe('skipped');
    expect(machine.beginReplay().ok).toBe(true);
    // A skipped side cannot report.
    expect(machine.dispatch({ type: 'side-finished', side: 'patched', outcome: 'ended' }).ok).toBe(false);
    machine.dispatch({ type: 'side-finished', side: 'broken', outcome: 'ended' });
    expect(machine.getView().state).toBe('revealing');
    machine.dispose();
  }, 30_000);

  it('drives loading -> replaying -> revealing -> compared and calls the producer only on reveal', async () => {
    const outcome = await loaded();
    const produce = vi.fn(() => SENDER);
    const visited: string[] = [];
    const stop = vi.fn();
    const startReplay = vi.fn(() => stop);
    let machine!: BlindReplayMachine;
    const onReplayFinished = vi.fn((context: { complete(c: unknown): void }) => {
      context.complete({ compared: true });
    });
    machine = createBlindReplayMachine({
      load: () => Promise.resolve({ ...outcome, expectationSource: produce }),
      startReplay,
      onReplayFinished,
    });
    machine.subscribe(() => {
      const state = machine.getView().state;
      if (visited[visited.length - 1] !== state) visited.push(state);
    });
    expect(machine.getView().state).toBe('loading');
    // Begin before load is illegal and starts nothing.
    expect(machine.beginReplay().ok).toBe(false);
    expect(startReplay).not.toHaveBeenCalled();

    machine.start();
    await until(() => machine.getView().state === 'replaying', 'replaying');
    expect(produce).not.toHaveBeenCalled();
    expect(machine.beginReplay().ok).toBe(true);
    expect(machine.beginReplay().ok).toBe(false);
    expect(startReplay).toHaveBeenCalledTimes(1);
    expect(produce).not.toHaveBeenCalled();

    machine.dispatch({ type: 'side-finished', side: 'patched', outcome: 'ended' });
    expect(produce).not.toHaveBeenCalled();
    machine.dispatch({ type: 'side-finished', side: 'broken', outcome: 'failed' });
    expect(produce).toHaveBeenCalledTimes(1);
    expect(visited).toEqual(['replaying', 'revealing', 'compared']);
    expect(machine.getView().comparison).toEqual({ compared: true });
    expect(machine.getView().revealed).toBe(SENDER);
    machine.dispose();
    expect(stop).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('a load that fails ends in error with the typed error and never starts the driver', async () => {
    const startReplay = vi.fn();
    const machine = createBlindReplayMachine({
      load: () => loadRecipientEntry({ kind: 'hash', hash: '#r1.abcde' }, { loadDonors }),
      startReplay,
    });
    machine.start();
    await until(() => machine.getView().state === 'error', 'error');
    expect(machine.getView().error?.kind).toBe('HashDecodeError');
    expect(machine.getView().streams).toBeNull();
    expect(machine.beginReplay().ok).toBe(false);
    expect(startReplay).not.toHaveBeenCalled();
    machine.dispose();
  });

  it('a throwing loader becomes a typed RecipientLoadFailure', async () => {
    const machine = createBlindReplayMachine({ load: () => Promise.reject(new Error('boom')) });
    machine.start();
    await until(() => machine.getView().state === 'error', 'error');
    expect(machine.getView().error).toEqual({ kind: 'RecipientLoadFailure', message: 'boom' });
    machine.dispose();
  });

  it('without a replay driver the replay cannot start and the view says so', async () => {
    window.location.hash = '#p1.f1-tfdt-jump.1.0.0';
    // `null` says the caller owns the replay side and attaches none, so the shell adds no default driver.
    const { container } = await mount({ recipient: { replayDriver: null } });
    await until(() => stateOf(container) === 'replaying', 'replaying');
    expect(q(container, 'start-replay')).toBeNull();
    expect(must(container, 'replay-unavailable').textContent).toContain('Nothing is playing');
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// Static: the replaying-phase modules never reach the Comparator or the sealed holder

describe('static blind-replay boundary', () => {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../recipient');
  /** Modules that render or feed the UI while the session is loading or replaying. */
  const REPLAYING_PHASE = [
    'view.tsx', 'stepper.tsx', 'lanes.tsx', 'provenance-panel.tsx', 'use-blind-replay.ts', 'describe-error.ts',
    // Task 17.2: the replay driver and its report run while replaying.
    'replay-driver.ts', 'replay-report.ts',
  ];
  /** Task 17.2: modules that load only after the `revealing` transition. */
  const POST_REVEAL = ['reveal.tsx', 'reveal-compare.ts', 'reveal-measure.ts'];

  const importsOf = (file: string): string[] => {
    const text = readFileSync(file, 'utf8');
    return [...text.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
  };
  const resolveModule = (from: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const base = resolve(dirname(from), spec);
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
      try {
        readFileSync(candidate);
        if (/\.(ts|tsx)$/.test(candidate)) return candidate;
      } catch {
        // try the next candidate
      }
    }
    return null;
  };
  /** Every source file reachable through relative imports. */
  const closure = (entry: string): Set<string> => {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of importsOf(file)) {
        const next = resolveModule(file, spec);
        if (next !== null) queue.push(next);
      }
    }
    return seen;
  };

  it('lists every recipient module, so a new one is classified on purpose', () => {
    const files = readdirSync(dir).filter((f) => /\.(ts|tsx)$/.test(f)).sort();
    const classified = [
      ...REPLAYING_PHASE,
      // Not rendering: the machine owns the sealed holder, and the entry builds the producers.
      'machine.ts', 'sealed.ts', 'entry.ts', 'expectation-source.ts', 'provenance.ts', 'streams.ts', 'ids.ts', 'types.ts', 'index.ts',
      // Task 17.2: the reveal side and the composition root that joins the two.
      ...POST_REVEAL, 'wiring.ts',
    ].sort();
    expect(files).toEqual(classified);
  });

  it('replaying-phase modules do not import the Comparator, the sealed holder, or the entry loader', () => {
    for (const name of REPLAYING_PHASE) {
      const imports = importsOf(join(dir, name));
      for (const spec of imports) {
        expect(spec, `${name} imports ${spec}`).not.toMatch(/comparator/);
        expect(spec, `${name} imports ${spec}`).not.toMatch(/(^|\/)sealed$/);
      }
    }
  });

  it('no replaying-phase module can reach the Comparator `compare` through its imports', () => {
    for (const name of REPLAYING_PHASE) {
      const reachable = [...closure(join(dir, name))].map((f) => f.replace(/\\/g, '/'));
      expect(reachable.filter((f) => /\/comparator\/(compare|index)\.ts$/.test(f)), name).toEqual([]);
    }
  });

  it('replaying-phase modules never name the sender expectation or call compare', () => {
    for (const name of REPLAYING_PHASE) {
      const text = readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(text, name).not.toMatch(/senderExpectation|SenderExpectation|\bcompare\s*\(|\bSealedExpectation\b/);
    }
  });

  it('only the post-reveal reveal-compare module imports the Comparator `compare`, and the driver never seeks', () => {
    const importers = readdirSync(dir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => importsOf(join(dir, f)).some((s) => /(^|\/)comparator(\/index)?$/.test(s)));
    expect(importers.sort()).toEqual(['reveal-compare.ts', 'reveal.tsx']);
    // `reveal.tsx` takes types only: it must not call `compare`.
    expect(readFileSync(join(dir, 'reveal.tsx'), 'utf8')).not.toMatch(/\bcompare\s*\(/);
    for (const name of ['replay-driver.ts', 'replay-report.ts']) {
      const text = readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(text, name).not.toMatch(/requestSeek|currentTime\s*=[^=]|\.seek\(|fetch\(|XMLHttpRequest/);
      expect(text, name).not.toMatch(/telemetry\/collector|collector\.(records|recordsFor)\b/);
    }
  });
  it('the machine does not import the Comparator and keeps the sealed holder out of its view', () => {
    const machine = readFileSync(join(dir, 'machine.ts'), 'utf8');
    expect(importsOf(join(dir, 'machine.ts')).filter((s) => /comparator/.test(s))).toEqual([]);
    expect(machine).not.toMatch(/sealed:\s*SealedExpectation\s*;/);
  });
});

/**
 * React bridge of the blind-replay machine (task 17.1).
 *
 * The hook builds one machine per entry (a hash string or a ZIP `File`), starts it in an effect, and
 * disposes it on cleanup. The component reads only `machine.getView()`, which has no expectation
 * before `revealing`. The hook does not import the Comparator or the sealed holder.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import { loadDonorTemplates } from '../app-data/donors';
import type { DonorLoadError, DonorTemplates } from '../app-data/donors';
import type { TelemetryCollector } from '../telemetry';
import { useTelemetry } from '../telemetry/react';
import type { ModeInfo } from '../ui/mode';
import { useWorkbench, useWorkbenchStore } from '../ui/store';
import { loadRecipientEntry } from './entry';
import { INITIAL_VIEW, createBlindReplayMachine } from './machine';
import type { BeginReplayResult, BlindReplayMachine, MachineView, RevealedContext } from './machine';
import type { RecipientEntry, RecipientVideos, ReplayDriver } from './types';

export interface RecipientOptions {
  /** Replaces the bundled donor loader (tests, or a host that preloads donors). */
  readonly loadDonors?: () => Promise<DonorTemplates | DonorLoadError>;
  /** Replaces `File.arrayBuffer()` when reading the ZIP. The bytes stay in memory. */
  readonly readPack?: (file: File) => Promise<Uint8Array>;
  /** Plays both streams in independent sessions (task 17.2). Without it, the replay cannot start. */
  readonly replayDriver?: ReplayDriver;
  /**
   * Runs when both replays are done and the expectation is unsealed (task 17.2): runs the Comparator
   * and calls `complete(comparison)`. The context carries the shared collector.
   */
  readonly onReplayFinished?: (context: RevealedContext & { readonly collector: TelemetryCollector }) => void;
}

const noopSubscribe = (): (() => void) => () => undefined;
const initialView = (): MachineView => INITIAL_VIEW;

const defaultReadPack = async (file: File): Promise<Uint8Array> => new Uint8Array(await file.arrayBuffer());

function entryOf(mode: ModeInfo, read: (file: File) => Promise<Uint8Array>): RecipientEntry | null {
  if (mode.source === 'hash') return { kind: 'hash', hash: mode.hash };
  if (mode.source === 'zip' && mode.packFile !== null) {
    const file = mode.packFile;
    return { kind: 'zip', fileName: file.name, size: file.size, read: () => read(file) };
  }
  return null;
}

export interface BlindReplayHandle {
  readonly view: MachineView;
  /** Whether a replay driver is attached, so "Start" can do something. */
  readonly canReplay: boolean;
  begin(): BeginReplayResult | null;
  readonly videoRefs: { readonly broken: RefObject<HTMLVideoElement | null>; readonly patched: RefObject<HTMLVideoElement | null> };
}

export function useBlindReplay(mode: ModeInfo, options: RecipientOptions = {}): BlindReplayHandle {
  const collector = useTelemetry();
  const store = useWorkbenchStore();
  const broken = useRef<HTMLVideoElement | null>(null);
  const patched = useRef<HTMLVideoElement | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const [machine, setMachine] = useState<BlindReplayMachine | null>(null);

  useEffect(() => {
    const entry = entryOf(mode, (file) => (latest.current.readPack ?? defaultReadPack)(file));
    if (entry === null) {
      setMachine(null);
      return undefined;
    }
    const hasDriver = latest.current.replayDriver !== undefined;
    const created = createBlindReplayMachine({
      load: () => loadRecipientEntry(entry, { loadDonors: latest.current.loadDonors ?? loadDonorTemplates }),
      ...(hasDriver
        ? {
            startReplay: (core) =>
              latest.current.replayDriver?.({
                ...core,
                collector,
                runtime: () => store.getState().runtime,
                videos: (): RecipientVideos => ({ broken: broken.current, patched: patched.current }),
              }),
          }
        : {}),
      ...(latest.current.onReplayFinished !== undefined
        ? { onReplayFinished: (revealed) => latest.current.onReplayFinished?.({ ...revealed, collector }) }
        : {}),
    });
    setMachine(created);
    created.start();
    return () => {
      created.dispose();
    };
    // A new hash or a new File is a new session.
  }, [mode.source, mode.hash, mode.packFile, collector, store]);

  // Changing the runtime while a replay runs stops both players, clears their telemetry, and returns
  // to the not-started state. It is legal only before the reveal, and it never moves a playhead.
  const runtime = useWorkbench((s) => s.runtime);
  const lastRuntime = useRef(runtime);
  useEffect(() => {
    if (lastRuntime.current === runtime) return;
    lastRuntime.current = runtime;
    machine?.resetReplay();
  }, [runtime, machine]);
  const view = useSyncExternalStore(
    machine?.subscribe ?? noopSubscribe,
    machine?.getView ?? initialView,
    machine?.getView ?? initialView,
  );
  const begin = useCallback(() => machine?.beginReplay() ?? null, [machine]);
  return { view, canReplay: machine?.canReplay ?? false, begin, videoRefs: { broken, patched } };
}

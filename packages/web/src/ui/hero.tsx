/**
 * Hero control bar (task 16.1; Requirements 18.8, 18.12).
 *
 * `HeroControls` is the contract that tasks 16.3-16.5 plug into without restructuring the shell:
 *
 *  - Task 16.3 reads `playRequestId` / `playbackState === 'requested'` from the store (or passes its
 *    own `HeroControls` overrides to `AppShell`), starts the two players, and reports real progress
 *    with `store.setPlaybackState('playing' | 'finished' | 'error')`.
 *  - Task 16.4/16.5 read `patchApplied` to choose the broken or the patched output to replay and to
 *    show the patch indicator.
 *
 * Pressing Play only records the request in the store. The comparison engine (task 16.3, `src/engine`)
 * picks it up, starts the two players, and reports real progress back. The controls themselves never
 * start playback, emit telemetry, or claim that any fault was observed.
 */
import { useMemo } from 'react';
import { useInitialState, DEFAULT_PATCH_CHIP, patchChipFromState } from './use-initial-state';
import type { PatchChip } from './use-initial-state';
import { useWorkbench, useWorkbenchStore } from './store';
import type { PlaybackState } from './store';
import { PatchIcon } from './icons';
import { EngineStatusLine } from './engine-panels';

export type { PlaybackState, PatchChip };

/** Props and callbacks of the hero control bar. */
export interface HeroControls {
  /** What the UI knows about comparison playback. Only the engine (16.3) moves it past `requested`. */
  readonly playbackState: PlaybackState;
  /** Increments on every Play press. */
  readonly playRequestId: number;
  /** True when the single-variable patched output is selected for replay. */
  readonly patchApplied: boolean;
  /** The one-field patch diff shown on the toggle (from Core's `applyCandidatePatch`). */
  readonly patchChip: PatchChip;
  /** Play button. Always enabled: there is no prerequisite interaction (Requirements 18.8, 18.12). */
  onPlayComparison(): void;
  /** Patch toggle. `next` is the requested value of `patchApplied`. */
  onTogglePatch(next: boolean): void;
}

/**
 * Wires `HeroControls` from the store and the initial state. `overrides` replace individual fields,
 * so a later task can substitute behavior without changing the shell.
 */
export function useHeroControls(overrides: Partial<HeroControls> = {}): HeroControls {
  const store = useWorkbenchStore();
  const playbackState = useWorkbench((s) => s.playbackState);
  const playRequestId = useWorkbench((s) => s.playRequestId);
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const initial = useInitialState();
  const patchChip = useMemo(
    () => (initial.status === 'ready' ? patchChipFromState(initial.state) : DEFAULT_PATCH_CHIP),
    [initial],
  );
  return {
    playbackState,
    playRequestId,
    patchApplied,
    patchChip,
    onPlayComparison: () => store.requestPlay(),
    onTogglePatch: (next) => store.setPatchApplied(next),
    ...overrides,
  };
}

/** Plain-language status for each playback state. Never says a fault was reproduced. */
export function playbackStatusText(state: PlaybackState): string {
  switch (state) {
    case 'idle':
      return 'Ready. One click plays both streams, no setup.';
    case 'requested':
      return 'Play requested. Waiting for the playback engine.';
    case 'playing':
      return 'Playing. Evidence is labeled by layer below.';
    case 'finished':
      return 'Playback finished.';
    case 'error':
      return 'Playback could not start.';
  }
}

export function HeroControlBar(props: HeroControls) {
  const { playbackState, patchApplied, patchChip, onPlayComparison, onTogglePatch } = props;
  return (
    <section
      aria-label="Comparison controls"
      data-testid="hero-controls"
      data-playback-state={playbackState}
      className="hero-bar"
    >
      <div className="hero-play">
        <button
          type="button"
          data-testid="play-comparison"
          className="btn-hero"
          onClick={onPlayComparison}
        >
          <span aria-hidden="true">⚡</span> Play Live Fault Comparison
        </button>
        <div className="flex flex-col gap-1">
          <p className="telemetry m-0" role="status" aria-live="polite" data-testid="playback-status">
            {playbackStatusText(playbackState)}
          </p>
          <EngineStatusLine />
        </div>
      </div>

      <div className="flex flex-col gap-1 sm:items-end">
        <button
          type="button"
          data-testid="patch-toggle"
          aria-pressed={patchApplied}
          className="patch-toggle"
          onClick={() => onTogglePatch(!patchApplied)}
        >
          <span className="patch-toggle-track" aria-hidden="true">
            <span className="patch-toggle-thumb" />
          </span>
          <span className="flex flex-col items-start text-left leading-tight">
            <span className="text-sm font-semibold text-ink">Apply Single-Variable Patch</span>
            <span className="telemetry">{patchApplied ? 'patched output selected' : 'broken output selected'}</span>
          </span>
        </button>
        <span className="patch-chip" data-testid="patch-diff-chip" title={chipTitle(patchChip)}>
          <PatchIcon width={12} height={12} />
          {patchChip.label}
        </span>
      </div>
    </section>
  );
}

function chipTitle(chip: PatchChip): string {
  return chip.field === null ? 'single-variable candidate patch' : `${chip.field}: ${chip.before} -> ${chip.after}`;
}

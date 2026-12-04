/**
 * App shell (task 16.1; Requirements 18.1, 19.4, 20.1).
 *
 * Landmarks: banner (header, value sentence, hero controls), main (three chambers + live lanes, or
 * the recipient view), contentinfo (footer). Sender mode shows the three-chamber workbench.
 * Recipient mode shows the blind-replay `RecipientView` (task 17.1).
 *
 * Nothing in this tree calls `fetch` or `XMLHttpRequest`. Startup data comes from bundled assets.
 */
import { useEffect, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { WorkbenchProvider } from './store';
import type { WorkbenchStore } from './store';
import { InitialStateProvider, useLoadedInitialState } from './use-initial-state';
import type { InitialStateLoader } from './use-initial-state';
import { VideoSlotsProvider } from './video-slots';
import { useMode } from './mode';
import { HeroControlBar, useHeroControls } from './hero';
import type { HeroControls } from './hero';
import { ChamberLeft, ChamberLeftReadouts } from './chamber-left';
import { ConduitCenter } from './conduit-center';
import { ChamberRight, ChamberRightReadouts } from './chamber-right';
import { LiveLanes } from './live-lanes';
import { ExperimentPanel } from './experiment-panel';
import { CrossOriginCounter } from './cross-origin-counter';
import { OpenPackButton } from './open-pack';
import { Footer } from './footer';
import { RecipientView, createRecipientWiring } from '../recipient';
import type { RecipientOptions, ReplayDriver, ReplayDriverOptions, RevealPanelProps } from '../recipient';
import { SourcesProvider } from '../sources';
import type { SourcesStore } from '../sources';
import type { PerformanceSource, TelemetryCollector } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { EngineProvider, useComparisonEngine } from '../engine/react';
import type { ComparisonEngineOptions } from '../engine/react';
import { ExperimentRunnerProvider, registerAllExperimentViews } from '../experiments';
import type { ExperimentRunnerOptions } from '../experiments';

export const VALUE_SENTENCE = 'Reproduce confidential video bugs on a safe Ghost body without exposing a single frame.';

export interface AppShellProps {
  /** Share the UI store with tests or the comparison engine. Defaults to a fresh store. */
  readonly store?: WorkbenchStore;
  /** Replaces the startup data loader (default: bundled `buildInitialState`). */
  readonly loadInitialState?: InitialStateLoader;
  /** Resource timing source for the cross-origin counter (default: browser Performance API). */
  readonly performanceSource?: PerformanceSource;
  /** Page origin for the cross-origin counter (default: `location.origin`). */
  readonly origin?: string;
  /** Share the left-source store (dropped folder state) with tests or the comparison engine. */
  readonly sourcesStore?: SourcesStore;
  /** Later tasks replace individual hero behaviors here without changing the shell. */
  readonly heroOverrides?: Partial<HeroControls>;
  /**
   * The shared Telemetry_Collector. The playback engine (task 16.3) attaches players `left` and
   * `right` to it; the conduit and live lanes read from it. Defaults to a new collector.
   */
  readonly telemetry?: TelemetryCollector;
  /**
   * Dependency-injection seam for the comparison engine (task 16.3): a fake runtime loader and
   * session factory let tests run the engine without Media Source Extensions.
   */
  readonly engine?: Omit<ComparisonEngineOptions, 'enabled'>;
  /**
   * Dependency-injection seam for the F2, F4 and F5 experiment views (task 16.6): a fake runtime
   * loader and session factory let tests run the live views without Media Source Extensions.
   */
  readonly experiments?: ExperimentRunnerOptions;
  /**
   * Recipient blind replay seams (task 17.1, 17.2). By default the shell wires the real replay driver,
   * reveal handler, and reveal panel. `replay` injects a runtime loader and session factory into the
   * real driver (tests without Media Source Extensions). A `replayDriver` of your own (or `null` for
   * none) means the caller owns the replay side, and no default driver, handler, or panel is added.
   */
  readonly recipient?: Omit<RecipientOptions, 'replayDriver'> & {
    readonly replayDriver?: ReplayDriver | null;
    readonly replay?: ReplayDriverOptions;
    readonly reveal?: ComponentType<RevealPanelProps>;
  };
}

export function AppShell(props: AppShellProps) {
  return (
    <WorkbenchProvider store={props.store}>
      <TelemetryProvider collector={props.telemetry}>
        <VideoSlotsProvider>
          <ShellBody {...props} />
        </VideoSlotsProvider>
      </TelemetryProvider>
    </WorkbenchProvider>
  );
}

function ShellBody({ loadInitialState, performanceSource, origin, heroOverrides, sourcesStore, engine, experiments, recipient }: AppShellProps) {
  const initial = useLoadedInitialState(loadInitialState);
  return (
    <InitialStateProvider value={initial}>
      <SourcesProvider store={sourcesStore}>
        <ExperimentRunnerProvider value={experiments ?? NO_EXPERIMENT_OPTIONS}>
          <ShellLayout
            performanceSource={performanceSource}
            origin={origin}
            heroOverrides={heroOverrides}
            engine={engine}
            recipient={recipient}
          />
        </ExperimentRunnerProvider>
      </SourcesProvider>
    </InitialStateProvider>
  );
}

const NO_EXPERIMENT_OPTIONS: ExperimentRunnerOptions = {};

function ShellLayout({
  performanceSource,
  origin,
  heroOverrides,
  engine: engineOptions,
  recipient,
}: Pick<AppShellProps, 'performanceSource' | 'origin' | 'heroOverrides' | 'engine' | 'recipient'>) {
  const mode = useMode();
  const hero = useHeroControls(heroOverrides);
  // One wiring per shell, so the driver and the reveal handler share one replay report.
  const [wired] = useState(() => createRecipientWiring(recipient?.replay));
  const callerOwnsReplay = recipient?.replayDriver !== undefined;
  const { replay: _replay, reveal: customReveal, replayDriver: customDriver, ...recipientRest } = recipient ?? {};
  const recipientOptions: RecipientOptions = {
    ...(callerOwnsReplay ? {} : wired.options),
    ...recipientRest,
    ...(customDriver !== undefined && customDriver !== null ? { replayDriver: customDriver } : {}),
  };
  const revealPanel = customReveal ?? (callerOwnsReplay ? undefined : wired.reveal);
  const sender = mode.mode === 'sender';

  // The live F2, F4 and F5 views (task 16.6) register on mount and unregister on unmount, so
  // importing them has no side effect. The panel reads the registry on its next render.
  const [, setViewsRegistered] = useState(false);
  useEffect(() => {
    const unregister = registerAllExperimentViews();
    setViewsRegistered(true);
    return () => {
      unregister();
    };
  }, []);

  // The comparison engine (task 16.3) lives for the whole shell. It reads the Play and patch state
  // from the store and writes real progress back. Recipient mode keeps it idle.
  const engine = useComparisonEngine({ ...engineOptions, enabled: sender });
  return (
    <EngineProvider value={engine}>
      <div className="canvas-bg min-h-screen" data-testid="app-shell" data-mode={mode.mode}>
        <a href="#workbench" className="skip-link">
          Skip to workbench
        </a>

        <header className="app-header mx-auto max-w-7xl px-6" data-testid="app-header">
          <p className="wordmark" data-testid="wordmark">
            Ghost <span>Stream</span>
          </p>
          <div className="header-status">
            <span className="mode-badge" data-testid="mode-badge" data-mode={mode.mode}>
              {sender ? 'Sender mode' : 'Recipient mode'}
            </span>
            <OpenPackButton onOpen={mode.openPack} />
            <CrossOriginCounter origin={origin} source={performanceSource} />
          </div>
        </header>

        <section className="mx-auto max-w-7xl px-6 pt-1" aria-label="Value proposition and comparison controls" data-testid="hero-band">
          <h1 className="value-sentence" data-testid="value-sentence">
            Reproduce <span className="hl-crimson">confidential video</span> bugs on a safe{' '}
            <span className="hl-cyan">Ghost body</span> without exposing a single frame.
          </h1>

          {sender ? <HeroControlBar {...hero} /> : null}
        </section>

        <main id="workbench" tabIndex={-1} className="mx-auto max-w-7xl px-6 pt-3" data-testid="app-main">
          {sender ? <SenderWorkbench /> : <RecipientView mode={mode} options={recipientOptions} reveal={revealPanel} />}
        </main>

        <Footer />
      </div>
    </EngineProvider>
  );
}

function SenderWorkbench(): ReactNode {
  return (
    <div className="flex flex-col gap-4" data-testid="sender-workbench">
      <div className="surgical-stage grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(17rem,0.7fr)_minmax(0,1fr)]">
        <ChamberLeft />
        <ConduitCenter />
        <ChamberRight />
      </div>
      <LiveLanes />
      <ExperimentPanel />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-2" data-testid="stage-readouts">
        <ChamberLeftReadouts />
        <ChamberRightReadouts />
      </div>
    </div>
  );
}

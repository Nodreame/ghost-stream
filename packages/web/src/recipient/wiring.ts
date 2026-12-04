/**
 * Composition root of the recipient replay (task 17.2).
 *
 * Builds the real replay driver, the reveal handler, and the reveal panel around ONE replay report,
 * so the handler can say how each side ended. The Comparator is reached only through
 * `reveal-compare.ts`, whose handler the machine calls after `revealing`. The replaying-phase modules
 * (`view.tsx`, `lanes.tsx`, `replay-driver.ts`, ...) do not import this file.
 */
import type { ComponentType } from 'react';
import { createReplayDriver } from './replay-driver';
import type { ReplayDriverOptions } from './replay-driver';
import { createReplayReport } from './replay-report';
import { RevealPanel } from './reveal';
import { createRevealHandler } from './reveal-compare';
import type { RevealPanelProps } from './view';
import type { RecipientOptions } from './use-blind-replay';
export interface RecipientWiring {
  readonly options: Required<Pick<RecipientOptions, 'replayDriver' | 'onReplayFinished'>>;
  readonly reveal: ComponentType<RevealPanelProps>;
}
export function createRecipientWiring(replay: ReplayDriverOptions = {}): RecipientWiring {
  const report = replay.report ?? createReplayReport();
  return {
    options: {
      replayDriver: createReplayDriver({ ...replay, report }),
      onReplayFinished: createRevealHandler(report),
    },
    reveal: RevealPanel,
  };
}

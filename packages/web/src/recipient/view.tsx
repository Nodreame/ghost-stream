/**
 * Recipient blind replay view (task 17.1; Requirements 22.1, 22.2, 15.6, 16.6).
 *
 * Renders the entry state, the state stepper, the typed error, the Media Provenance Report summary,
 * and, once loaded, the two real players with live readouts and the runtime switcher.
 *
 * Blind-replay rule: this module receives the machine's public view, which has no expectation before
 * `revealing`. It imports neither the sealed holder nor the Comparator. The reveal and comparison
 * panel for `revealing` and `compared` is injected through the `reveal` prop (task 17.2), so this
 * tree has no static path to the Comparator while loading or replaying.
 */
import type { ComponentType } from 'react';
import { ArrowLeftIcon } from '../ui/icons';
import type { ModeInfo } from '../ui/mode';
import { RuntimeSwitcher } from '../ui/runtime-switcher';
import { describeRecipientError } from './describe-error';
import { SEALED_NOTICE } from './ids';
import { ReplayLanes, ReplayVideos } from './lanes';
import type { MachineView } from './machine';
import { ProvenancePanel } from './provenance-panel';
import { RecipientStepper } from './stepper';
import { useBlindReplay } from './use-blind-replay';
import type { RecipientOptions } from './use-blind-replay';
import './recipient.css';

/** Props of the panel that shows the revealed expectation and the comparison (task 17.2). */
export interface RevealPanelProps {
  readonly view: MachineView;
}

export interface RecipientViewProps {
  readonly mode: ModeInfo;
  readonly options?: RecipientOptions;
  /** Rendered only in `revealing` and `compared`. */
  readonly reveal?: ComponentType<RevealPanelProps>;
}

/** The one line under the title. It is derived from the mode only, so it is there at first render. */
export function entryDetail(mode: ModeInfo): string {
  const { source, decoded, packFile } = mode;
  if (source === 'zip' && packFile !== null) {
    return `Repro Pack selected: ${packFile.name} (${packFile.size.toLocaleString('en-US')} B).`;
  }
  if (decoded !== null && 'kind' in decoded) {
    return `This link cannot be opened: ${decoded.reason}. Playback will not start.`;
  }
  if (decoded !== null) {
    return `Recipe link decoded: ${decoded.faultExperiment} on ${decoded.donorId}, ${decoded.segments.length} segments.`;
  }
  return 'No recipe selected.';
}

const EXPECTATION_NOTE: Readonly<Record<'hash' | 'zip', string>> = {
  hash: 'A link carries no sender observations. At the reveal, the expectation is the structural prediction derived from the recipe.',
  zip: 'At the reveal, the expectation stored in the pack is shown next to what this replay observed.',
};

export function RecipientView({ mode, options, reveal: RevealPanel }: RecipientViewProps) {
  const replay = useBlindReplay(mode, options);
  const { view } = replay;
  const error = view.error === null ? null : describeRecipientError(view.error);
  const provenance = view.provenance ?? (view.error?.kind === 'ProvenanceFailed' ? view.error.summary : null);
  const playing = view.state === 'replaying' || view.state === 'revealing' || view.state === 'compared';
  const sealedPhase = view.state === 'loading' || view.state === 'replaying';

  return (
    <section
      aria-labelledby="recipient-title"
      data-testid="recipient-shell"
      data-source={mode.source}
      data-state={view.state}
      className="chamber-cyan flex flex-col gap-4 p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="recipient-title" className="eyebrow" style={{ color: 'var(--color-cyan-glow)' }} data-testid="recipient-title">
          Recipient blind replay
        </h2>
        <button type="button" className="btn-ghost" data-testid="back-to-sender" onClick={mode.returnToSender}>
          <ArrowLeftIcon width={14} height={14} />
          Back to sender workbench
        </button>
      </div>

      <p className="text-ink" data-testid="recipient-detail">
        {entryDetail(mode)}
      </p>
      {mode.source === 'hash' ? (
        <p className="telemetry" data-testid="recipient-hash">
          {mode.hash.length > 64 ? `${mode.hash.slice(0, 64)}…` : mode.hash}
        </p>
      ) : null}

      <RecipientStepper state={view.state} failedAt={view.failedAt} />

      {sealedPhase || view.state === 'error' ? (
        <p className="rc-notice" role="note" data-testid="sealed-notice">
          {SEALED_NOTICE}.
        </p>
      ) : null}
      {mode.source !== 'none' ? (
        <p className="telemetry m-0" data-testid="expectation-source-note">
          {EXPECTATION_NOTE[mode.source]}
        </p>
      ) : null}

      {error !== null ? (
        <div className="rc-error" role="alert" data-testid="recipient-error" data-error-kind={error.kind}>
          <h3 data-testid="recipient-error-title">{error.title}</h3>
          <p data-testid="recipient-error-message">{error.message}</p>
          {error.entry !== null ? (
            <p className="telemetry" data-testid="recipient-error-entry">
              entry <b>{error.entry}</b>
            </p>
          ) : null}
        </div>
      ) : null}

      {view.state === 'loading' || provenance !== null ? <ProvenancePanel summary={provenance} /> : null}

      {view.entry !== null ? (
        <p className="telemetry m-0" data-testid="recipient-entry">
          {view.entry.faultExperiment} · donor {view.entry.donorId} · {view.entry.segmentCount} segments · from{' '}
          {view.entry.source === 'zip' ? 'pack' : 'link'}
        </p>
      ) : null}

      {playing ? (
        <div className="grid gap-3" data-testid="recipient-replay">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <RuntimeSwitcher disabled={view.state === 'revealing' || view.state === 'compared'} />
            {replay.canReplay && !view.replay.started && view.state === 'replaying' ? (
              <button type="button" className="btn-hero" data-testid="start-replay" onClick={() => replay.begin()}>
                Start blind replay
              </button>
            ) : null}
          </div>
          {view.state === 'replaying' && view.replay.started ? (
            <p className="telemetry m-0" data-testid="runtime-reset-note">
              Changing the runtime now stops both players, clears their telemetry, and returns to the start. No playhead is moved.
            </p>
          ) : null}
          {view.state === 'revealing' || view.state === 'compared' ? (
            <p className="telemetry m-0" data-testid="runtime-locked-note">
              The runtime is locked after the reveal. Reopen the recipe to measure another runtime blind.
            </p>
          ) : null}
          {!replay.canReplay && view.state === 'replaying' ? (
            <p className="telemetry m-0" data-testid="replay-unavailable">
              No replay driver is attached to this session. Nothing is playing.
            </p>
          ) : null}
          {view.streams?.patchNote != null ? (
            <p className="telemetry m-0" data-testid="patch-note">
              No Candidate_Patch applies: {view.streams.patchNote}
            </p>
          ) : null}
          <ReplayVideos status={view.replay} refs={replay.videoRefs} />
          <ReplayLanes />
        </div>
      ) : null}

      {view.state === 'revealing' || view.state === 'compared' ? (
        RevealPanel !== undefined ? (
          <RevealPanel view={view} />
        ) : (
          <p className="telemetry m-0" data-testid="reveal-pending">
            Both replays finished. The sender expectation is unsealed.
          </p>
        )
      ) : null}
    </section>
  );
}

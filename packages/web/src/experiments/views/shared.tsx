/**
 * Small presentational pieces shared by the F2, F4 and F5 views (task 16.6).
 *
 * Every readout carries one Evidence_Layer tag. The pieces hold no state and read no telemetry.
 */
import type { ReactNode } from 'react';
import { EvidenceTag } from '../../ui/evidence-legend';
import type { EvidenceLayer } from '../../telemetry/types';
import { RUN_PHASE_TEXT } from './use-run-control';
import type { RunControl } from './use-run-control';
import type { TrialPhase, TrialView } from './runner';

export const TRIAL_PHASE_TEXT: Readonly<Record<TrialPhase | 'not-started', string>> = {
  'not-started': 'not started',
  running: 'running',
  ended: 'ended',
  error: 'error',
  'timed-out': 'timed out',
};

export function RunBar(props: {
  readonly prefix: string;
  readonly run: RunControl;
  /** `false` until the donors loaded, so Run cannot start a stream that does not exist. */
  readonly ready: boolean;
  readonly onRun: () => void;
  readonly runtimeNote: string;
  readonly children?: ReactNode;
}) {
  const { prefix, run } = props;
  const busy = run.phase === 'loading-runtime';
  const label =
    run.phase === 'idle' || run.phase === 'error'
      ? 'Run'
      : run.phase === 'loading-runtime'
        ? 'Loading…'
        : run.phase === 'running'
          ? 'Restart'
          : 'Run again';
  return (
    <div className="exp-run-bar" data-testid={`${prefix}-run-bar`}>
      <button
        type="button"
        className="btn-ghost exp-run-button"
        data-testid={`${prefix}-run`}
        disabled={busy || !props.ready}
        onClick={props.onRun}
      >
        {label}
      </button>
      {props.children}
      <span className="exp-run-state" role="status" aria-live="polite" data-testid={`${prefix}-status`} data-phase={run.phase}>
        <span className="engine-dot" data-live={run.phase === 'running'} aria-hidden="true" />
        {RUN_PHASE_TEXT[run.phase]}
      </span>
      <span className="telemetry">{props.runtimeNote}</span>
    </div>
  );
}

/** One labelled readout: layer tag, label, value. */
export function Readout(props: {
  readonly layer: EvidenceLayer;
  readonly label: string;
  readonly children: ReactNode;
  readonly testId?: string;
  readonly state?: string;
}) {
  return (
    <div className="exp-readout" data-testid={props.testId} data-layer={props.layer} data-state={props.state}>
      <EvidenceTag layer={props.layer} />
      <span className="exp-readout-label">{props.label}</span>
      <b
        className="telemetry exp-readout-value"
        data-testid={props.testId === undefined ? undefined : `${props.testId}-value`}
      >
        {props.children}
      </b>
    </div>
  );
}

/** Where one trial's `<video>` is shown. The runner appends the session's element here. */
export function TrialVideo(props: {
  readonly hostRef: (element: HTMLElement | null) => void;
  readonly testId: string;
  readonly tone?: 'cyan' | 'crimson' | 'emerald';
  readonly caption: string;
}) {
  return (
    <div className={`video-slot exp-video-slot exp-video-${props.tone ?? 'cyan'}`} data-testid={props.testId}>
      <div ref={props.hostRef} className="exp-video-host" />
      <span className="video-slot-caption">{props.caption}</span>
    </div>
  );
}

export const trialPhaseText = (view: TrialView | null): string => TRIAL_PHASE_TEXT[view?.phase ?? 'not-started'];

export function ViewMessage(props: { readonly testId: string; readonly children: ReactNode; readonly error?: boolean }) {
  return (
    <p
      className={props.error === true ? 'engine-message engine-message-error' : 'engine-message'}
      role={props.error === true ? 'alert' : 'status'}
      data-testid={props.testId}
    >
      {props.children}
    </p>
  );
}

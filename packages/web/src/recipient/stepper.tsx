/** State stepper of the blind replay (task 17.1): loading, replaying, revealing, compared. */
import { BLIND_REPLAY_STEPS } from './types';
import type { BlindReplayState } from './types';
import './recipient.css';

const LABELS: Readonly<Record<(typeof BLIND_REPLAY_STEPS)[number], string>> = {
  loading: 'Loading',
  replaying: 'Replaying',
  revealing: 'Revealing',
  compared: 'Compared',
};

export type StepStatus = 'done' | 'current' | 'upcoming' | 'failed';

/** Pure: the status of one step for the current state. */
export function stepStatus(
  step: (typeof BLIND_REPLAY_STEPS)[number],
  state: BlindReplayState,
  failedAt: BlindReplayState | null,
): StepStatus {
  const index = BLIND_REPLAY_STEPS.indexOf(step);
  if (state === 'error') {
    const failedIndex = failedAt === null ? 0 : BLIND_REPLAY_STEPS.indexOf(failedAt as (typeof BLIND_REPLAY_STEPS)[number]);
    if (index < failedIndex) return 'done';
    return index === failedIndex ? 'failed' : 'upcoming';
  }
  const current = BLIND_REPLAY_STEPS.indexOf(state);
  // `compared` is the last step, so it counts as reached rather than in progress.
  if (state === 'compared' && step === 'compared') return 'done';
  if (index < current) return 'done';
  return index === current ? 'current' : 'upcoming';
}

export function RecipientStepper(props: { readonly state: BlindReplayState; readonly failedAt: BlindReplayState | null }) {
  return (
    <ol className="rc-stepper" aria-label="Blind replay progress" data-testid="recipient-stepper" data-state={props.state}>
      {BLIND_REPLAY_STEPS.map((step, i) => {
        const status = stepStatus(step, props.state, props.failedAt);
        return (
          <li
            key={step}
            className="rc-step"
            data-status={status}
            data-testid={`step-${step}`}
            aria-current={status === 'current' ? 'step' : undefined}
          >
            <span className="rc-step-index" aria-hidden="true">
              {i + 1}
            </span>
            <span>{LABELS[step]}</span>
          </li>
        );
      })}
    </ol>
  );
}

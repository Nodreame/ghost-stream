/**
 * Public_Timing_Disclosure gate state (task 16.7; Requirements 18.5, 18.6, 18.10).
 *
 * Two states, `unconfirmed` and `confirmed`, and a pure reducer over three actions.
 *
 * ## Who reads this state
 *
 * ONLY the three export actions (URL hash copy, Repro_Pack ZIP download, GitHub Issue Markdown) and the
 * gate component that renders them. Playback, the hero controls, the timeline graft conduit, the
 * Fault_Experiment panel and the evidence views never import this module (a static test checks it), so
 * no state of the gate can disable or alter them.
 *
 * ## Reset on change
 *
 * What the sender confirms is the disclosure of ONE recipe: its timing values differ per experiment and
 * per case. A confirmation given for F1 therefore must not carry over to F5. `useDisclosureGate(key)`
 * takes a key that identifies the disclosed content (experiment id plus case id). Whenever the key
 * changes, the state is `unconfirmed` again, and a confirmation is stored together with the key it was
 * given for. The stored key is compared on every render and a mismatch stores the reset at once, so
 * going F1 -> F5 -> F1 does not bring the F1 confirmation back.
 */
import { useCallback, useReducer } from 'react';

export type DisclosureState = 'unconfirmed' | 'confirmed';
export type DisclosureAction = 'confirm' | 'revoke' | 'reset';

export const INITIAL_DISCLOSURE_STATE: DisclosureState = 'unconfirmed';

/**
 * `confirm` -> `confirmed`. `revoke` and `reset` -> `unconfirmed`. Pure, total, and idempotent per action.
 * `reset` has the same effect as `revoke`; it names the system-initiated case (the disclosed content changed).
 */
export function reduceDisclosure(state: DisclosureState, action: DisclosureAction): DisclosureState {
  switch (action) {
    case 'confirm':
      return 'confirmed';
    case 'revoke':
    case 'reset':
      return 'unconfirmed';
    default:
      return state;
  }
}

interface KeyedState {
  /** The key the stored state was given for. */
  readonly key: string;
  readonly state: DisclosureState;
  /** Counts confirmations, so a result shown for one confirmation is never shown for a later one. */
  readonly epoch: number;
}

interface KeyedAction {
  /** The key the dispatching component rendered with. An action for another key starts from `unconfirmed`. */
  readonly key: string;
  readonly action: DisclosureAction;
}

function reduceKeyed(current: KeyedState, { key, action }: KeyedAction): KeyedState {
  const base = current.key === key ? current.state : INITIAL_DISCLOSURE_STATE;
  const next = reduceDisclosure(base, action);
  const epoch = next === 'confirmed' && base !== 'confirmed' ? current.epoch + 1 : current.epoch;
  return { key, state: next, epoch };
}

export interface DisclosureGateHandle {
  readonly state: DisclosureState;
  readonly confirmed: boolean;
  /** Increases with every new confirmation. */
  readonly epoch: number;
  readonly confirm: () => void;
  readonly revoke: () => void;
  /** Flips the state. For a single checkbox-style control. */
  readonly toggle: () => void;
}

/**
 * Gate state for the disclosure identified by `key`. Starts `unconfirmed`, and is `unconfirmed` again
 * whenever `key` changes, including when the key later changes back (see the module comment).
 */
export function useDisclosureGate(key: string): DisclosureGateHandle {
  const [stored, dispatch] = useReducer(reduceKeyed, { key, state: INITIAL_DISCLOSURE_STATE, epoch: 0 });
  if (stored.key !== key) {
    // The disclosed content changed: store the reset now (React re-renders this component at once), so a
    // confirmation given for the old key cannot come back when the key changes back.
    dispatch({ key, action: 'reset' });
  }
  const state = stored.key === key ? stored.state : INITIAL_DISCLOSURE_STATE;
  const confirm = useCallback(() => dispatch({ key, action: 'confirm' }), [key]);
  const revoke = useCallback(() => dispatch({ key, action: 'revoke' }), [key]);
  const toggle = useCallback(
    () => dispatch({ key, action: state === 'confirmed' ? 'revoke' : 'confirm' }),
    [key, state],
  );
  return { state, confirmed: state === 'confirmed', epoch: stored.epoch, confirm, revoke, toggle };
}

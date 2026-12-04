/**
 * The sealed Sender_Expectation holder (task 17.1; Requirement 22.1, 22.2; Architecture Invariant 2).
 *
 * The value sits in a closure. It is not a property of any object, so it cannot reach React props,
 * React state, the store, the DOM, or a serialized snapshot. `reveal()` hands it out only while the
 * machine is in `revealing`. In every other state it returns a typed `ExpectationSealed` refusal and
 * does not even call the producer.
 *
 * `produce` runs lazily and only inside `reveal()`:
 *  - ZIP entry: returns the expectation stored in the pack (parsed once by `extractPack`).
 *  - Link entry: a link carries no Sender_Expectation, so the producer rebuilds the structural
 *    prediction from the public recipe and its regrafted output at the reveal transition.
 */
import type { SenderExpectation, TypedError } from '@ghost-stream/core';
import type { BlindReplayState } from './types';

export type ExpectationSealedError = TypedError<'ExpectationSealed'> & { readonly state: BlindReplayState };
export type ExpectationUnavailableError = TypedError<'ExpectationUnavailable'> & { readonly message: string };

export interface SealedExpectation {
  /** The expectation while the machine is `revealing`, otherwise a typed error. Never throws. */
  reveal(): SenderExpectation | ExpectationSealedError | ExpectationUnavailableError;
}

/** Produces the expectation. Called only by `reveal()` while the machine is `revealing`. */
export type ExpectationProducer = () => SenderExpectation;

export function createSealedExpectation(
  produce: ExpectationProducer,
  currentState: () => BlindReplayState,
): SealedExpectation {
  return Object.freeze({
    reveal() {
      const state = currentState();
      if (state !== 'revealing') return { kind: 'ExpectationSealed', state } as ExpectationSealedError;
      try {
        return produce();
      } catch (cause) {
        return {
          kind: 'ExpectationUnavailable',
          message: cause instanceof Error ? cause.message : 'the sender expectation could not be produced',
        } as ExpectationUnavailableError;
      }
    },
  });
}

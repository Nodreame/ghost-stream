import type { TypedError } from '@ghost-stream/core';
import type { PlayerSession } from './session';
import type { Result } from './types';

/**
 * The ONLY playhead write in `src/player/` (Requirement 20.4, Invariant 2).
 *
 * It exists as an explicit stimulus for the F4 cold/warm seek trials, where the harness itself
 * (never another player) decides to move one player. Rules:
 * - It acts on the one session passed in and reads no other session.
 * - It first records a `stimulus` telemetry record naming who requested it, so the move is
 *   documented as harness context and can never be mistaken for evidence of a fault.
 * - It must never be called from a handler that reacts to another player's state. A static test
 *   asserts this file holds the only playhead write in the directory.
 */

export type SeekError =
  | (TypedError<'session-destroyed'> & { readonly playerId: string })
  | (TypedError<'invalid-seek-time'> & { readonly time: number });

/** `reason` names the requester, for example `'f4-cold-trial'`. It is stored as `requestedBy`. */
export function requestSeek(session: PlayerSession, time: number, reason: string): Result<number, SeekError> {
  if (session.state === 'destroyed') return { ok: false, error: { kind: 'session-destroyed', playerId: session.id } };
  if (!Number.isFinite(time) || time < 0) return { ok: false, error: { kind: 'invalid-seek-time', time } };
  session.collector.recordStimulus(session.context, 'seek', reason, time);
  session.video.currentTime = time;
  return { ok: true, value: time };
}

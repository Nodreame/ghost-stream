/**
 * Plain-text descriptions of the typed errors the recipient flow can show (task 17.1; Requirements
 * 15.6, 16.6). Every message ends with the fact that playback did not start. The text of a pack
 * error names the entry, as Requirement 16.6 asks, and nothing else from the pack.
 */
import type { RecipientError } from './types';

export interface ErrorDescription {
  /** The typed error `kind`, for `data-error-kind`. */
  readonly kind: string;
  readonly title: string;
  readonly message: string;
  /** The pack entry a `PackAllowlistError` names. */
  readonly entry: string | null;
}

const NO_PLAYBACK = 'Playback will not start.';

export function describeRecipientError(error: RecipientError): ErrorDescription {
  switch (error.kind) {
    case 'HashDecodeError': {
      const title =
        error.reason === 'malformed'
          ? 'Malformed link'
          : error.reason === 'truncated'
            ? 'Truncated link'
            : 'Unknown link version';
      return { kind: error.kind, title, message: `This link cannot be opened: ${error.reason} (${error.message}). ${NO_PLAYBACK}`, entry: null };
    }
    case 'PackAllowlistError':
      return {
        kind: error.kind,
        title: 'Repro Pack rejected',
        message: `Pack entry "${error.entry}" was rejected: ${error.message}. ${NO_PLAYBACK}`,
        entry: error.entry,
      };
    case 'PackReadError':
      return { kind: error.kind, title: 'Repro Pack unreadable', message: `The file could not be read: ${error.message}. ${NO_PLAYBACK}`, entry: null };
    case 'ProvenanceFailed':
      return { kind: error.kind, title: 'Media Provenance Report failed', message: error.message, entry: null };
    case 'UnknownDonorError':
      return { kind: error.kind, title: 'Unknown donor', message: `The recipe names a donor this build does not ship ("${error.donorId}"). ${NO_PLAYBACK}`, entry: null };
    case 'RecipientLoadFailure':
      return { kind: error.kind, title: 'Could not load', message: `${error.message} ${NO_PLAYBACK}`, entry: null };
    default:
      return {
        kind: error.kind,
        title: 'Could not prepare the stream',
        message: `The Ghost_Stream_Output could not be prepared (${error.kind}). ${NO_PLAYBACK}`,
        entry: null,
      };
  }
}

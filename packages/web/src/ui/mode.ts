/**
 * Mode router (task 16.1; Requirements 18.1, 15.6).
 *
 * Sender mode is the default workbench. Recipient mode is selected by either:
 *  - a non-empty URL hash that decodes through Core `decodeHash`, or that carries a pack/recipe
 *    prefix (`#p1.` preset short code, `#r1.` self-contained recipe), or
 *  - a ZIP the user opened (`openPack`).
 * Any other hash (for example an in-page anchor) leaves the app in sender mode.
 *
 * A hash that looks like a recipe but does not decode still selects recipient mode, so the
 * recipient shell can show the typed decode error. Playback never starts on that path.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { SELF_CONTAINED_PREFIX, SHORT_CODE_PREFIX, decodeHash, isTypedError } from '@ghost-stream/core';
import type { HashDecodeError, TimelineRecipe } from '@ghost-stream/core';
import { useWorkbench, useWorkbenchStore } from './store';

export type AppMode = 'sender' | 'recipient';
export type ModeSource = 'none' | 'hash' | 'zip';

const stripHash = (hash: string): string => (hash.startsWith('#') ? hash.slice(1) : hash);

/** True when the hash starts with a recipe/pack prefix (`p1.` or `r1.`). */
export function hasRecipePrefix(hash: string): boolean {
  const h = stripHash(hash);
  return h.startsWith(`${SHORT_CODE_PREFIX}.`) || h.startsWith(`${SELF_CONTAINED_PREFIX}.`);
}

/** Pure mode derivation from a `location.hash` value. */
export function deriveMode(hash: string): AppMode {
  const h = stripHash(hash);
  if (h === '') return 'sender';
  if (hasRecipePrefix(h)) return 'recipient';
  return isTypedError(decodeHash(h)) ? 'sender' : 'recipient';
}

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

/** The current `location.hash`, updated on `hashchange`. */
export function useLocationHash(): string {
  return useSyncExternalStore(
    subscribeToHash,
    () => window.location.hash,
    () => '',
  );
}

export interface ModeInfo {
  readonly mode: AppMode;
  readonly source: ModeSource;
  /** The raw hash (with `#`) when `source === 'hash'`, otherwise `''`. */
  readonly hash: string;
  /** Decoded hash result when `source === 'hash'`, otherwise `null`. */
  readonly decoded: TimelineRecipe | HashDecodeError | null;
  readonly packFile: File | null;
  /** Selects recipient mode with a ZIP. The file is only held, not read, in task 16.1. */
  openPack(file: File): void;
  /** Clears the ZIP and the hash, returning to sender mode. */
  returnToSender(): void;
}

export function useMode(): ModeInfo {
  const hash = useLocationHash();
  const store = useWorkbenchStore();
  const packFile = useWorkbench((s) => s.packFile);

  const hashMode = useMemo(() => deriveMode(hash), [hash]);
  const decoded = useMemo(() => (hashMode === 'recipient' ? decodeHash(hash) : null), [hash, hashMode]);

  const openPack = useCallback((file: File) => store.openPack(file), [store]);
  const returnToSender = useCallback(() => {
    store.closePack();
    if (window.location.hash !== '') window.location.hash = '';
  }, [store]);

  if (packFile !== null) {
    return { mode: 'recipient', source: 'zip', hash: '', decoded: null, packFile, openPack, returnToSender };
  }
  if (hashMode === 'recipient') {
    return { mode: 'recipient', source: 'hash', hash, decoded, packFile: null, openPack, returnToSender };
  }
  return { mode: 'sender', source: 'none', hash: '', decoded: null, packFile: null, openPack, returnToSender };
}

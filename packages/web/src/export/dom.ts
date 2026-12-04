/**
 * The only DOM-touching code of the export actions (task 16.7).
 *
 * Both helpers are small, take their browser dependencies as an injectable object, and never throw:
 * `downloadBytes` reports failure through the exception of the injected dependency (the caller wraps it
 * in a typed result), and `copyText` returns `false` when no copy path works. Neither helper reads the
 * network. A download is a local `Blob`, an object URL, and a click on an anchor, so the bytes never
 * leave the browser through this module.
 */

/** Browser pieces `downloadBytes` needs. Tests inject fakes. */
export interface DownloadDeps {
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
  readonly createAnchor: () => HTMLAnchorElement;
  readonly appendAnchor: (anchor: HTMLAnchorElement) => void;
  /** Runs `fn` after the click has been handled, so the object URL is still valid for the download. */
  readonly defer: (fn: () => void) => void;
}

export const ZIP_MIME = 'application/zip';
export const MARKDOWN_MIME = 'text/markdown;charset=utf-8';

function browserDownloadDeps(): DownloadDeps {
  return {
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    createAnchor: () => document.createElement('a'),
    appendAnchor: (anchor) => {
      document.body.appendChild(anchor);
    },
    defer: (fn) => {
      setTimeout(fn, 0);
    },
  };
}

/**
 * Saves `bytes` as `fileName` through a `Blob`, an object URL and an anchor click, then revokes the
 * object URL. The caller chooses `fileName`; it must hold no customer data.
 */
export function downloadBytes(
  fileName: string,
  bytes: Uint8Array,
  mime: string = ZIP_MIME,
  deps: DownloadDeps = browserDownloadDeps(),
): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = deps.createObjectURL(blob);
  try {
    const anchor = deps.createAnchor();
    anchor.href = url;
    anchor.download = fileName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    deps.appendAnchor(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    deps.defer(() => deps.revokeObjectURL(url));
  }
}

/** Browser pieces `copyText` needs. */
export interface CopyDeps {
  /** `navigator.clipboard.writeText`, or `null` where the async clipboard is unavailable. */
  readonly writeText: ((text: string) => Promise<void>) | null;
  /** Selection-based fallback (a hidden textarea and `execCommand('copy')`). Returns success. */
  readonly legacyCopy: (text: string) => boolean;
}

function browserCopyDeps(): CopyDeps {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  return {
    writeText: clipboard?.writeText ? (text) => clipboard.writeText(text) : null,
    legacyCopy: (text) => {
      if (typeof document === 'undefined') return false;
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      try {
        area.select();
        return typeof document.execCommand === 'function' && document.execCommand('copy');
      } catch {
        return false;
      } finally {
        area.remove();
      }
    },
  };
}

/** Copies `text` to the clipboard. Resolves `true` on success and `false` when no copy path works. */
export async function copyText(text: string, deps: CopyDeps = browserCopyDeps()): Promise<boolean> {
  if (deps.writeText !== null) {
    try {
      await deps.writeText(text);
      return true;
    } catch {
      // Fall through to the selection-based fallback (for example, no clipboard permission).
    }
  }
  try {
    return deps.legacyCopy(text);
  } catch {
    return false;
  }
}

/**
 * Moves the page to `hash` (`#<code>`), so the mode router switches to recipient mode. The `hashchange`
 * event of a real browser fires on its own after the assignment. An environment that does not fire it
 * (a test DOM) gets one synthetic event, which the router reads idempotently from `location.hash`.
 */
export function navigateToHash(hash: string): void {
  if (typeof window === 'undefined') return;
  const previous = window.location.href;
  window.location.hash = hash;
  if (typeof HashChangeEvent !== 'undefined') {
    window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL: previous, newURL: window.location.href }));
  }
}

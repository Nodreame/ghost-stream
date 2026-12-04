/**
 * Pure URI -> Virtual_FS path normalization (Requirement 19.3).
 *
 * Absolute http(s) URIs are resolved by PATH ONLY: scheme, host, port, userinfo,
 * query and fragment are discarded, so an original CDN host can never influence
 * what is looked up and never reaches any network. No DOM or network API is used.
 */

/** A `VirtualFS` maps a normalized relative path (no leading `/`) to its bytes. */
export type VirtualFS = Map<string, Uint8Array>;

export type VfsPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'unsupported-scheme'; readonly scheme: string }
  | { readonly ok: false; readonly reason: 'empty-path' };

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

type Reduced =
  | { readonly kind: 'path'; readonly rooted: boolean; readonly raw: string }
  | { readonly kind: 'opaque'; readonly value: string }
  | { readonly kind: 'rejected'; readonly scheme: string };

/** Drops everything from the first `?` or `#`. */
function stripQueryAndHash(s: string): string {
  const cut = s.search(/[?#]/);
  return cut === -1 ? s : s.slice(0, cut);
}

/** Drops a leading `//authority` (network-path reference) and returns the remaining path. */
function stripAuthority(rest: string): string {
  // `rest` starts with `//`; the authority runs until the next `/`, `?` or `#`.
  const m = /^\/\/[^/?#]*/.exec(rest);
  return m ? rest.slice(m[0].length) : rest;
}

function reduce(uri: string): Reduced {
  const trimmed = uri.trim();
  const m = SCHEME_RE.exec(trimmed);
  if (m) {
    const scheme = (m[1] as string).toLowerCase();
    const afterScheme = trimmed.slice(m[0].length);
    if (scheme === 'http' || scheme === 'https') {
      const path = stripQueryAndHash(stripAuthority(afterScheme.startsWith('//') ? afterScheme : `//${afterScheme}`));
      return { kind: 'path', rooted: true, raw: path };
    }
    if (scheme === 'vfs') {
      const body = afterScheme.startsWith('//') ? stripAuthority(afterScheme) : afterScheme;
      return { kind: 'path', rooted: true, raw: stripQueryAndHash(body) };
    }
    if (scheme === 'blob' || scheme === 'data') {
      // Opaque, self-contained keys: matched exactly, never dereferenced.
      return { kind: 'opaque', value: trimmed };
    }
    return { kind: 'rejected', scheme };
  }
  if (trimmed.startsWith('//')) {
    return { kind: 'path', rooted: true, raw: stripQueryAndHash(stripAuthority(trimmed)) };
  }
  return { kind: 'path', rooted: trimmed.startsWith('/'), raw: stripQueryAndHash(trimmed) };
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Percent-decodes each segment, then resolves `.`/`..` without ever escaping the root. */
function resolveSegments(raw: string): string {
  const stack: string[] = [];
  for (const rawSegment of raw.split('/')) {
    const segment = safeDecode(rawSegment);
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      stack.pop(); // clamped at the root: popping an empty stack is a no-op
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

/**
 * Typed variant of {@link normalizeToVfsPath}. `baseDir` is a directory (a plain
 * path or an absolute http(s)/vfs URI); it only applies to non-rooted `uri`s.
 */
export function resolveVfsPath(uri: string, baseDir?: string): VfsPathResult {
  const target = reduce(uri);
  if (target.kind === 'rejected') return { ok: false, reason: 'unsupported-scheme', scheme: target.scheme };
  if (target.kind === 'opaque') return { ok: true, path: target.value };

  let raw = target.raw;
  if (!target.rooted && baseDir !== undefined && baseDir !== '') {
    const base = reduce(baseDir);
    if (base.kind === 'rejected') return { ok: false, reason: 'unsupported-scheme', scheme: base.scheme };
    if (base.kind === 'path') raw = `${base.raw}/${raw}`;
  }
  const path = resolveSegments(raw);
  return path === '' ? { ok: false, reason: 'empty-path' } : { ok: true, path };
}

/**
 * Maps a URI to its Virtual_FS key, or `null` when it cannot be represented
 * (unsupported scheme such as `ftp:`/`file:`, or an empty path).
 *
 * - `http(s)://host[:port]/a/b.m4s?x=1#h` -> `a/b.m4s` (scheme + host + query + hash dropped)
 * - `vfs:` URIs and `//host/path` resolve by path only; `blob:`/`data:` are kept verbatim
 * - percent-escapes are decoded safely (malformed escapes stay literal)
 * - `.` / `..` are resolved and clamped at the root; leading `/` is removed
 */
export function normalizeToVfsPath(uri: string, baseDir?: string): string | null {
  const r = resolveVfsPath(uri, baseDir);
  return r.ok ? r.path : null;
}

/**
 * Resolves `uri` against the *file* URL `baseUrl` (its last path segment is
 * dropped, as in RFC 3986) and returns the Virtual_FS key, or `null`.
 */
export function resolveAgainst(baseUrl: string, uri: string): string | null {
  const base = reduce(baseUrl);
  if (base.kind !== 'path') return null;
  const dir = base.raw.slice(0, Math.max(0, base.raw.lastIndexOf('/')));
  return normalizeToVfsPath(uri, dir === '' ? '/' : dir);
}

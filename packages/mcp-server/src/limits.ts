/**
 * Size limits and the response cap of the recipient MCP server (Requirement 23.6).
 *
 * Every tool response is built from a fixed field allowlist (recipe fields, report fields, hashes and
 * counts) and then passed through {@link capResponse}, so no response can exceed 64 KiB of serialized
 * JSON whatever the input contains.
 */

/** Maximum size of one serialized tool response, in bytes (Requirement 23.6). */
export const MAX_RESPONSE_BYTES = 64 * 1024;

/** Largest `.zip` or `.json` file the server reads from disk. A real Repro Pack is well under 1 MiB. */
export const MAX_INPUT_FILE_BYTES = 64 * 1024 * 1024;

/** Largest inline `recipe_json` argument, in UTF-8 bytes. */
export const MAX_INLINE_RECIPE_BYTES = 1024 * 1024;

/** Largest hash argument, in characters. Core's own URL budget is 2048; this only guards the argument. */
export const MAX_HASH_CHARS = 4096;

/** Longest path argument, in characters. */
export const MAX_PATH_CHARS = 4096;

/** Most entries a pack ZIP may declare in its central directory. */
export const MAX_PACK_ENTRIES = 4096;

/** Most uncompressed bytes a pack ZIP may declare in total (guards `unzipSync` against ZIP bombs). */
export const MAX_PACK_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

/** Strings at or below this length are never shortened by {@link capResponse}. */
const MIN_SHORTENABLE_STRING = 64;

const encoder = new TextEncoder();

/** UTF-8 byte length of `text`. */
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

export interface CappedResponse {
  /** Compact JSON, at most `maxBytes` UTF-8 bytes. */
  readonly text: string;
  /** True when content was removed to fit. The text then carries `truncated: true`. */
  readonly truncated: boolean;
}

interface Shortenable {
  readonly kind: 'array' | 'string';
  readonly path: string;
  readonly size: number;
  readonly container: Record<string, unknown> | unknown[];
  readonly key: string | number;
}

function collect(value: unknown, path: string, out: Shortenable[], container?: Shortenable['container'], key?: string | number): void {
  if (Array.isArray(value)) {
    if (value.length > 0 && container !== undefined && key !== undefined) {
      out.push({ kind: 'array', path, size: utf8Length(JSON.stringify(value)), container, key });
    }
    value.forEach((item, i) => collect(item, `${path}[${i}]`, out, value, i));
  } else if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const k of Object.keys(record)) collect(record[k], path === '' ? k : `${path}.${k}`, out, record, k);
  } else if (typeof value === 'string' && value.length > MIN_SHORTENABLE_STRING && container !== undefined && key !== undefined) {
    out.push({ kind: 'string', path, size: utf8Length(value), container, key });
  }
}

/**
 * Serialize `body` to compact JSON of at most `maxBytes` UTF-8 bytes.
 *
 * When `body` already fits it is returned unchanged. Otherwise the cap is met deterministically: the
 * largest array (or, when no array is left, the longest string) is halved, repeatedly, until the text
 * fits. The result then carries `truncated: true` and `truncation.omitted`, which lists each shortened
 * path with the number of items (or characters) removed. When nothing can be shortened, a minimal
 * `{ truncated: true, truncation: { reason: 'response-too-large' } }` body is returned.
 * The returned text never exceeds `maxBytes`.
 */
export function capResponse(body: Record<string, unknown>, maxBytes: number = MAX_RESPONSE_BYTES): CappedResponse {
  const full = JSON.stringify(body);
  if (utf8Length(full) <= maxBytes) return { text: full, truncated: false };

  const work = JSON.parse(full) as Record<string, unknown>;
  const omitted = new Map<string, { unit: 'items' | 'characters'; count: number }>();
  const assemble = (): string =>
    JSON.stringify({
      ...work,
      truncated: true,
      truncation: {
        limitBytes: maxBytes,
        omitted: [...omitted.entries()].map(([path, v]) => ({ path, unit: v.unit, count: v.count })),
      },
    });

  for (;;) {
    const text = assemble();
    if (utf8Length(text) <= maxBytes) return { text, truncated: true };
    const candidates: Shortenable[] = [];
    collect(work, '', candidates);
    let best: Shortenable | undefined;
    for (const c of candidates) if (best === undefined || c.size > best.size) best = c;
    if (best === undefined) break;
    const target = (best.container as Record<string | number, unknown>)[best.key];
    if (best.kind === 'array') {
      const arr = target as unknown[];
      const keep = arr.length >> 1;
      const prior = omitted.get(best.path);
      omitted.set(best.path, { unit: 'items', count: (prior?.count ?? 0) + arr.length - keep });
      arr.length = keep;
    } else {
      const str = target as string;
      const keep = str.length >> 1;
      const prior = omitted.get(best.path);
      omitted.set(best.path, { unit: 'characters', count: (prior?.count ?? 0) + str.length - keep });
      (best.container as Record<string | number, unknown>)[best.key] = str.slice(0, keep);
    }
  }

  const minimal = JSON.stringify({
    truncated: true,
    truncation: { limitBytes: maxBytes, reason: 'response-too-large', omitted: [] },
  });
  return { text: minimal, truncated: true };
}

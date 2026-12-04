/**
 * Hash_Codec (Requirement 15): deterministic, URL-safe recipe strings for the shareable URL hash.
 *
 * Hash string formats. Strings never carry the leading `#`; the budget of {@link HASH_BUDGET} characters
 * is measured on the string returned by {@link encodeRecipe}, i.e. WITHOUT `#`. {@link decodeHash}
 * tolerates one leading `#` so `location.hash` can be passed straight in.
 *
 *   Short preset code   `p1.<presetId>.<presetVersion>`   e.g. `p1.f1-tfdt-jump.1.0.0`
 *     `p1` is the short-code format version. `presetId` is a `BuiltInPreset.id` (letters, digits, `-`, `_`; no `.`),
 *     `presetVersion` is the preset's `version` (everything after the second `.`). Decoding rebuilds the
 *     recipe with `BuiltInPreset.build()` and runs `normalizeRecipe`.
 *
 *   Self-contained      `r1.<base64url(utf8(canonicalRecipeJson))>`
 *     `r1` is the self-contained format version; the payload is unpadded RFC 4648 section 5 base64url.
 *     Over {@link HASH_BUDGET} characters, `encodeRecipe` returns `exceeds-budget` and directs the user to
 *     the Repro_Pack (ZIP); it never truncates.
 *
 * `decodeHash` error reasons:
 *   - `unknown-version`: the format tag is a well-formed but unsupported version (`r2.`, `p9.`), the
 *     preset id or preset version is not a built-in, or the JSON `schemaVersion` is an unsupported number.
 *   - `truncated`: the string is a proper prefix of something valid: a prefix of the format tag, a prefix of a
 *     known short code, an empty payload, a payload whose base64url length is `1 mod 4` (no encoder emits
 *     that), or payload JSON that starts with `{` and ends inside an open string/object/array.
 *   - `malformed`: everything else (empty input, unknown tag shape, invalid characters, non-canonical base64url,
 *     invalid UTF-8, JSON that does not parse, a recipe `normalizeRecipe` rejects, input over the budget).
 * Decoding never throws and never yields a recipe other than `normalizeRecipe`'s output. A caller must treat
 * a `HashDecodeError` as "do not start playback".
 *
 * Pure TypeScript: no `node:*`, no DOM (UTF-8 is hand-rolled because the build targets plain ES2022).
 */
import type { TypedError } from './errors.js';
import { builtInPresets, type BuiltInPreset } from './presets/index.js';
import {
  canonicalRecipeJson,
  normalizeRecipe,
  type RecipeError,
  type TimelineRecipe,
} from './recipe/index.js';
import { fromBase64Url, toBase64Url } from './util/base64.js';

/** Maximum length, in characters, of a hash string returned by {@link encodeRecipe} (no leading `#`). */
export const HASH_BUDGET = 2048;

export const SHORT_CODE_PREFIX = 'p1';
export const SELF_CONTAINED_PREFIX = 'r1';

export type HashDecodeError = TypedError<'HashDecodeError'> & {
  readonly reason: 'malformed' | 'truncated' | 'unknown-version';
  readonly message: string;
};

export type EncodeResult =
  | { readonly kind: 'preset'; readonly code: string }
  | { readonly kind: 'self-contained'; readonly hash: string }
  | {
      readonly kind: 'exceeds-budget';
      /** Length the self-contained hash would have had. */
      readonly length: number;
      readonly budget: number;
      readonly message: string;
    };

/** True when a hash string of this length fits the URL budget. Pure; exported for boundary tests. */
export function isWithinHashBudget(hash: string): boolean {
  return hash.length <= HASH_BUDGET;
}

const decodeFail = (reason: HashDecodeError['reason'], message: string): HashDecodeError => ({
  kind: 'HashDecodeError',
  reason,
  message,
});

// ---------------------------------------------------------------------------
// Short preset codes
// ---------------------------------------------------------------------------

const PRESET_ID_RE = /^[A-Za-z0-9_-]+$/;
const PRESET_VERSION_RE = /^[A-Za-z0-9._-]+$/;

/** The short code for a preset, or `undefined` when its id/version cannot be written URL-safely. */
export function presetShortCode(preset: Pick<BuiltInPreset, 'id' | 'version'>): string | undefined {
  if (!PRESET_ID_RE.test(preset.id) || !PRESET_VERSION_RE.test(preset.version)) return undefined;
  return `${SHORT_CODE_PREFIX}.${preset.id}.${preset.version}`;
}

// ---------------------------------------------------------------------------
// UTF-8
// ---------------------------------------------------------------------------

function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.codePointAt(i) as number;
    if (cp > 0xffff) i++;
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd; // lone surrogate (JSON.stringify never emits one)
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return Uint8Array.from(out);
}

/** Strict UTF-8 decode; `undefined` on any invalid sequence (overlong, surrogate, out of range, truncated). */
function utf8Decode(bytes: Uint8Array): string | undefined {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i] as number;
    let need = 0;
    let cp = 0;
    let min = 0;
    if (b < 0x80) {
      cp = b;
    } else if (b >= 0xc2 && b <= 0xdf) {
      need = 1;
      cp = b & 0x1f;
      min = 0x80;
    } else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      cp = b & 0x0f;
      min = 0x800;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      cp = b & 0x07;
      min = 0x10000;
    } else {
      return undefined;
    }
    for (let k = 1; k <= need; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) return undefined;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
    out += String.fromCodePoint(cp);
    i += need + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

/**
 * Encode a recipe as a hash string (without `#`).
 *
 * The recipe is normalized first; an invalid recipe returns its {@link RecipeError}. A recipe whose
 * canonical JSON equals a built-in preset's canonical JSON becomes a short code. Anything else becomes
 * `r1.<base64url(canonicalJson)>`, or `exceeds-budget` when that string is longer than {@link HASH_BUDGET}.
 * Pure and deterministic: the same recipe always yields the same string.
 */
export function encodeRecipe(
  recipe: TimelineRecipe,
  presets: readonly BuiltInPreset[] = builtInPresets,
): EncodeResult | RecipeError {
  const normalized = normalizeRecipe(recipe);
  if (isRecipeError(normalized)) return normalized;
  const canonical = canonicalRecipeJson(normalized);

  for (const preset of presets) {
    const code = presetShortCode(preset);
    if (code === undefined) continue;
    const presetRecipe = normalizeRecipe(preset.build());
    if (isRecipeError(presetRecipe)) continue;
    if (presetRecipe.recipeVersion === preset.version && canonicalRecipeJson(presetRecipe) === canonical) {
      return { kind: 'preset', code };
    }
  }

  const hash = `${SELF_CONTAINED_PREFIX}.${toBase64Url(utf8Encode(canonical))}`;
  if (!isWithinHashBudget(hash)) {
    return {
      kind: 'exceeds-budget',
      length: hash.length,
      budget: HASH_BUDGET,
      message:
        `Recipe is too large for a shareable URL hash (${hash.length} > ${HASH_BUDGET} characters). ` +
        'Export a Repro_Pack (ZIP) instead.',
    };
  }
  return { kind: 'self-contained', hash };
}

function isRecipeError(v: unknown): v is RecipeError {
  return typeof v === 'object' && v !== null && (v as { kind?: unknown }).kind === 'RecipeError';
}

// ---------------------------------------------------------------------------
// Decode
// ---------------------------------------------------------------------------

/**
 * Decode a hash string into the normalized recipe, or return a {@link HashDecodeError}.
 * One leading `#` is ignored. Never throws.
 */
export function decodeHash(
  hash: string,
  presets: readonly BuiltInPreset[] = builtInPresets,
): TimelineRecipe | HashDecodeError {
  try {
    return decodeHashUnsafe(typeof hash === 'string' ? hash : '', presets);
  } catch (e) {
    // Defensive: the decoder is written not to throw. If a preset builder does, surface a typed error.
    return decodeFail('malformed', `unexpected failure while decoding: ${String(e)}`);
  }
}

function decodeHashUnsafe(input: string, presets: readonly BuiltInPreset[]): TimelineRecipe | HashDecodeError {
  const hash = input.startsWith('#') ? input.slice(1) : input;
  if (hash.length === 0) return decodeFail('malformed', 'empty hash');
  if (hash.length > HASH_BUDGET) {
    return decodeFail('malformed', `hash is longer than the ${HASH_BUDGET}-character budget`);
  }

  const dot = hash.indexOf('.');
  const tag = dot < 0 ? hash : hash.slice(0, dot);

  if (dot < 0 && (tag === 'p' || tag === 'r' || tag === SHORT_CODE_PREFIX || tag === SELF_CONTAINED_PREFIX)) {
    return decodeFail('truncated', 'hash ends inside the format tag');
  }
  if (tag === SHORT_CODE_PREFIX) return decodePresetCode(hash, presets);
  if (tag === SELF_CONTAINED_PREFIX) return decodeSelfContained(hash.slice(dot + 1));
  if (/^[a-z][0-9]+$/.test(tag)) return decodeFail('unknown-version', `unsupported hash version "${tag}"`);
  return decodeFail('malformed', 'unrecognized hash format');
}

function decodePresetCode(code: string, presets: readonly BuiltInPreset[]): TimelineRecipe | HashDecodeError {
  let prefixOfKnown = false;
  for (const preset of presets) {
    const known = presetShortCode(preset);
    if (known === undefined) continue;
    if (known === code) {
      const built = normalizeRecipe(preset.build());
      if (isRecipeError(built)) return decodeFail('malformed', `preset "${preset.id}" does not build a valid recipe`);
      return built;
    }
    if (known.startsWith(code)) prefixOfKnown = true;
  }
  if (prefixOfKnown) return decodeFail('truncated', 'short code ends before the preset id/version is complete');

  const m = /^p1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9._-]+)$/.exec(code);
  if (m === null) return decodeFail('malformed', 'malformed short code');
  return decodeFail('unknown-version', `unknown preset "${m[1]}" version "${m[2]}"`);
}

function decodeSelfContained(payload: string): TimelineRecipe | HashDecodeError {
  if (payload.length === 0) return decodeFail('truncated', 'empty payload');
  if (payload.length % 4 === 1) return decodeFail('truncated', 'payload ends mid-character');

  const bytes = fromBase64Url(payload);
  if (!(bytes instanceof Uint8Array)) return decodeFail('malformed', `invalid base64url payload: ${bytes.message}`);

  const json = utf8Decode(bytes);
  if (json === undefined) return decodeFail('malformed', 'payload is not valid UTF-8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json.startsWith('{') && endsInsideOpenValue(json)
      ? decodeFail('truncated', 'payload JSON ends before it is complete')
      : decodeFail('malformed', 'payload is not valid JSON');
  }

  const recipe = normalizeRecipe(parsed);
  if (isRecipeError(recipe)) {
    const sv = typeof parsed === 'object' && parsed !== null ? (parsed as { schemaVersion?: unknown }).schemaVersion : undefined;
    if (recipe.field === 'schemaVersion' && typeof sv === 'number') {
      return decodeFail('unknown-version', recipe.message);
    }
    return decodeFail('malformed', `invalid recipe: ${recipe.message}`);
  }
  return recipe;
}

/** True when `text` leaves a string, object, or array open at its end (so more input could complete it). */
function endsInsideOpenValue(text: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return inString || depth > 0;
}

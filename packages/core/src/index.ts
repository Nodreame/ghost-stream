/**
 * Public API of `@ghost-stream/core` (task 13.3; Requirements 30.3, 30.6).
 *
 * Core is zero-DOM, zero-fs and zero-network. Every fallible function returns its value or a plain
 * `TypedError` (`{ kind: '...' }`) instead of throwing.
 *
 * Exports are grouped by who may use them. The grouping is documentation only (TypeScript has no
 * visibility tiers), but it keeps the privacy boundary visible to consumers:
 *
 *  - SENDER-ONLY (customer parsing): `extractRecipe` and `buildParsedCustomerStream`
 *    (`recipe/extract.ts`). They read timing derived from customer media on the sender's machine.
 *    The recipient-side MCP server (`packages/mcp-server`) MUST NOT import them.
 *  - PUBLIC / RECIPIENT-SAFE: everything else. `graftGhostStream` accepts ONLY a normalized public
 *    `TimelineRecipe` and a public `DonorTemplate`, so it can never see customer `mdat` bytes,
 *    filenames, CDN URLs or `udta`/`meta` boxes (`tests/import-graph.test.ts` enforces that
 *    `graft.ts` cannot reach the extractor or disclosure modules).
 *
 * Name-collision policy: every module below is re-exported with `export *` and the build fails
 * (TS2308) if two modules ever export the same name, so no aliasing is currently needed.
 * `TimelineRangeError` (timeline) uses `kind: 'RangeError'`, `ParseError` (ISO-BMFF) uses
 * `kind: 'ParseError'`, `HlsParseError` (playlist) uses `kind: 'HlsParseError'`, and `PackError`
 * is the union of the pack error kinds. Those type names are intentionally distinct, so none of
 * them needs an alias. Test helpers (`tests/helpers/*`) are never exported.
 */

/** Core package version. */
export const CORE_VERSION = '0.1.0';

// ---------------------------------------------------------------------------
// PUBLIC / RECIPIENT-SAFE
// ---------------------------------------------------------------------------

// Typed-error convention and small utilities.
export * from './errors.js';
export * from './util/hex.js';
export * from './util/base64.js';
export * from './hash/sha256.js';

// Rational arithmetic, cross-timescale conversion and common-origin / base-shift computation.
export * from './timeline/index.js';

// ISO-BMFF parser / serializer. `stripPrivateBoxes` is a sanitizer and is safe for any side.
export * from './isobmff/index.js';

// HLS M3U8 parser / generator.
export * from './hls/index.js';

// Versioned public recipe: schema, normalization, canonical JSON, public timing disclosure.
// (`extractRecipe` / `buildParsedCustomerStream` are re-exported by this barrel too; see the
// SENDER-ONLY block below for the explicit list.)
export * from './recipe/index.js';

// Public donor template loader (no I/O; callers supply the bytes).
export * from './donor/index.js';

// Ghost stream generator: (recipe, donor) -> output. Never receives customer media.
export * from './graft.js';

// Built-in F1..F5 presets.
export * from './presets/index.js';

// Single-variable candidate patch engine.
export * from './patch.js';

// Media Provenance verifier and report.
export * from './provenance.js';

// Shareable URL hash codec.
export * from './hash-codec.js';

// Offline repro pack (fflate ZIP) and self-contained launcher.
export * from './pack.js';
export * from './launcher.js';

// GitHub issue Markdown renderer.
export * from './issue.js';

// ---------------------------------------------------------------------------
// SENDER-ONLY (customer parsing)
// ---------------------------------------------------------------------------
// Exported through `./recipe/index.js` above. Listed here so the distinction stays explicit and
// compile-checked: removing or renaming one of these breaks this file.
export { DEFAULT_RECIPE_VERSION, buildParsedCustomerStream, extractRecipe } from './recipe/extract.js';
export type {
  CustomerSegmentTiming,
  CustomerSegmentTrackTiming,
  CustomerTrackTiming,
  ExtractRecipeOptions,
  ParsedCustomerStream,
} from './recipe/extract.js';

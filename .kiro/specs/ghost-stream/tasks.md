# Implementation Plan: Ghost Stream

## Overview

Implementation language is TypeScript (strict, ESM, Node >= 20), as fixed by the design. Work proceeds bottom-up so each step builds on the previous one and ends wired into a running whole:

1. `@ghost-stream/core` foundations, then ISO-BMFF and HLS parsers and serializers.
2. Rational and BigInt timeline arithmetic with `baseShift`.
3. Recipe extraction and normalization, DonorTemplate loading, and the Grafter.
4. F1-F5 presets, Patch_Engine, and A/V analysis.
5. Provenance verification, Hash_Codec, Pack_Builder (injectable `runtimeBundle`, classic-script launcher), and Issue_Generator.
6. `@ghost-stream/web`: Virtual_FS and Virtual_Loader, dual pinned `hls.js` runtimes, telemetry, sender mode (Instant_Comparison, export-only disclosure gating), and recipient blind replay.
7. `@ghost-stream/mcp-server`, then CI and verify gates.

The six required property-based tests P1-P6 live in `packages/core/tests/pbt` (`fast-check`, at least 100 runs each). They are required tasks. Neither they nor their parent tasks carry the optional `*` marker.

## Tasks

- [x] 1. Core foundation and shared primitives
  - [x] 1.1 Set up core module layout and shared primitives
    - Confirm `packages/core/tsconfig.json` extends `tsconfig.base.json` with `strict: true`. Add `vitest.config.ts` (include `tests/**/*.test.ts`) so `pnpm test` and `pnpm test:pbt` resolve `tests/` and `tests/pbt/`.
    - Create the `src/` layout from the design: `isobmff/`, `hls/`, `timeline/`, `recipe/`, `donor/`, `presets/`, plus top-level `graft.ts`, `patch.ts`, `provenance.ts`, `hash-codec.ts`, `pack.ts`, `issue.ts`.
    - Add shared helpers: a typed-error convention (`{ kind: ... }` return values, never thrown), and hex and base64 helpers that use no DOM or Node API.
    - Add a minimal `Rational` type with `reduce` and `gcd` in `src/timeline/rational.ts`.
    - Add a synchronous pure-TypeScript SHA-256 in `src/hash/sha256.ts` that uses neither `node:crypto` nor `crypto.subtle`, so Core stays zero-DOM and zero-fs.
    - _Requirements: 4.1, 30.6_

  - [x] 1.2 Add donor fixture loader for tests
    - Create `packages/core/tests/helpers/donors.ts`. It reads `packages/donors/assets/manifest.json` and the donor files with `node:fs` (tests only, never `src/`).
    - Return the manifest, per-donor `initBytes` and `segments`, and the `samples` entries, so later tests can build DonorTemplates with no I/O in Core.
    - _Requirements: 6.2, 30.6_

  - [ ]* 1.3 Write unit tests for SHA-256 and Rational reduction
    - Check SHA-256 against known NIST vectors and the `initSha256` values in the donor manifest.
    - Check Rational normalization (lowest terms, positive denominator).
    - _Requirements: 4.1, 14.1_

- [x] 2. ISO-BMFF parser and serializer
  - [x] 2.1 Implement box reader primitives and `ParseError`
    - In `src/isobmff/`, implement a `DataView`-based box header reader (32-bit size, 64-bit `largesize`, `uuid`) with a nesting depth counter capped at 16.
    - Return `ParseError { kind, offset, boxType, message }` for a declared size beyond the remaining bytes, depth over 16, or a missing required child. Never throw.
    - Define `RawBox`, `TrackInfo`, `SampleTiming`, `TrunBox`, `TfdtBox`, `TrafBox`, `MoofBox`, `ParsedInit`, and `ParsedSegment` as in the design.
    - _Requirements: 1.8_

  - [x] 2.2 Implement `parseInitSegment` and `parseMediaSegment`
    - Return per track the ID, `mdhd` timescale, and `trex` defaults. Return every `moof` > `traf` > `tfhd`/`tfdt`/`trun` in file order.
    - Decode `tfdt` v0 (32-bit) and v1 (64-bit) to `BigInt` with no precision loss up to 2^64 - 1.
    - Resolve per-sample duration, size, flags, and composition offset using `tfhd` and `trex` defaults. Expose both `decodeTime` (Decode_Timeline) and `presentationTime` (Presentation_Timeline), and the sample-to-`mdat` byte ranges.
    - Handle multiple `traf` per `moof` and multiple `trun` per `traf`. Keep unknown boxes as `RawBox`.
    - Do NOT zero-normalize any track. Return raw ticks. Common_Origin is applied later in Timeline_Arithmetic.
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9_

  - [x] 2.3 Implement `serializeInitSegment` and `serializeMediaSegment`
    - Write parsed structures back to bytes. Parse then serialize with no modification must yield byte-identical output.
    - Emit unknown boxes unchanged. Write `tfdt` as v1 if the value exceeds 2^32 - 1, otherwise preserve the original version.
    - Accept `mdatPayloads` as a parameter so the Grafter can pass donor payload bytes through unchanged.
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5_

  - [ ]* 2.4 Write unit tests for ISO-BMFF parse and serialize
    - Parse every `donor-video-2s`, `donor-av-beat`, and `sample-confidential-board` segment, then serialize and assert byte identity.
    - Assert `tfdt` v0 and v1 decoding, multi-`traf` and multi-`trun` sample ranges, and `ParseError` offsets for truncated and over-deep inputs.
    - _Requirements: 1.3, 1.4, 1.7, 1.8, 2.3, 2.4, 2.5_

  - [x] 2.5 Write property test P4: ISO-BMFF parser robustness
    - **Property 4: ISO-BMFF parser robustness**
    - File: `packages/core/tests/pbt/p4-isobmff-robustness.test.ts`. Use `fast-check` with `numRuns >= 100`. Tag the test `Feature: ghost-stream, Property 4`.
    - Build the synthetic fMP4 generator in `tests/helpers/fmp4-builder.ts` (1-4 tracks, 1-3 `traf` per `moof`, 1-3 `trun` per `traf`, `tfdt` v0 and v1). Task 10.2 (P2) reuses it.
    - Assert parse > serialize > parse structural equality, and that sample counts and duration sums equal the generator inputs.
    - Fuzz truncation at every offset and mutated box sizes and types. Assert the result is a structure or a `ParseError` with `offset <= input length`, that box reads are bounded in proportion to input length, and that no untyped exception is thrown.
    - On failure, surface the `fast-check` seed and shrunk counterexample.
    - **Validates: Requirements 27.1, 27.2, 27.3, 27.4, 27.5, 27.6, 1.1, 1.2, 1.5, 1.6, 1.7, 1.8, 2.1, 2.2, 2.3, 2.5**

- [x] 3. HLS playlist parser and generator
  - [x] 3.1 Implement `parsePlaylist`
    - In `src/hls/`, return version, target duration, media sequence, playlist type, `EXT-X-MAP` URI, end-list flag, and an ordered segment list.
    - For each segment, return `extinf` as an exact `Rational` (parse the decimal string without floating point), the URI, and the `EXT-X-DISCONTINUITY` and `EXT-X-GAP` flags for tags immediately preceding it.
    - Preserve unmodeled tags in order via `unmodeledTags`.
    - Return `HlsParseError { line }` when `#EXTM3U` is missing or an `EXTINF` has no URI.
    - _Requirements: 3.1, 3.2, 3.5, 3.6_

  - [x] 3.2 Implement `generatePlaylist`
    - Emit the canonical form: `\n` line endings, trailing newline, deterministic tag order, `EXTINF` rendered from the rational with a stable decimal format.
    - Round-trip unmodeled tags. Parse > generate > parse must yield an equal playlist.
    - _Requirements: 3.3, 3.4, 3.6_

  - [ ]* 3.3 Write unit tests for the HLS parser and generator
    - Cover the three donor and sample playlists, an unmodeled-tag round trip, `GAP` and `DISCONTINUITY` flag attachment, and error line numbers.
    - _Requirements: 3.1, 3.2, 3.4, 3.5, 3.6_

- [x] 4. Timeline arithmetic with Common_Origin and baseShift
  - [x] 4.1 Implement full Rational operations
    - Extend `src/timeline/rational.ts` with `add`, `subtract`, `scale`, `compare`, `fromTicks`, and decimal-string parsing. Every value is a `BigInt` numerator and denominator in lowest terms with `den > 0`.
    - Represent `tfdt` values as `BigInt` ticks plus a timescale.
    - Compute segment boundaries from the exact rational origin and cumulative rational durations, never by summing previously quantized durations.
    - _Requirements: 4.1, 4.2, 4.6_

  - [x] 4.2 Implement `toTimescale` with half-up quantization
    - Convert between timescales in rational form and quantize only at the output boundary. Round half up and return `{ ticks, quantizationError }`, with the error as a signed Rational in target ticks.
    - Return a typed `RangeError` for a result outside `[0, 2^64 - 1]`.
    - _Requirements: 4.3, 4.4, 4.7_

  - [x] 4.3 Implement `computeCommonOriginAndBaseShift`
    - Subtract one Common_Origin and add one `baseShift` to every track, using the same values for all tracks.
    - Compute `baseShift` as the smallest non-negative integer multiple of `1/gcd(all track timescales)` seconds that makes every output tick count at least 0. Return 0 when none would be negative.
    - Add `baseShift` as whole ticks per track, so it adds no quantization error and leaves AV_Delta unchanged.
    - Return a typed `RangeError` (naming track and tick value) only when no baseShift can bring a value into `[0, 2^64 - 1]`, such as an overflow above 2^64 - 1.
    - _Requirements: 4.5, 4.7, 4.8, 4.9, 4.10, 1.9_

  - [x] 4.4 Write property test P1: rational boundary preservation and bounded rounding
    - **Property 1: Rational boundary preservation and bounded, non-accumulating rounding**
    - File: `packages/core/tests/pbt/p1-rational-boundaries.test.ts`. Use `fast-check` with `numRuns >= 100`. Tag the test `Feature: ghost-stream, Property 1`.
    - Generate duration lists and timescale pairs from 1000, 48000, 90000, and 44100. Assert exact preservation when the rational boundary is an integer in the target timescale.
    - Assert `|quantizationError| <= 0.5` tick at every index for sequences up to length 1000, independent of index.
    - Assert that writing then parsing a v1 `tfdt` returns the identical `BigInt` over `[0, 2^64 - 1]` (use the serializer and parser from tasks 2.2 and 2.3).
    - Assert that converting A > B > A returns a value within 1 tick of the original.
    - On failure, surface the `fast-check` seed and shrunk counterexample.
    - **Validates: Requirements 24.1, 24.2, 24.3, 24.4, 24.5, 24.6, 1.3, 1.4, 2.4, 4.1, 4.2, 4.3, 4.4, 4.6, 4.7**

  - [ ]* 4.5 Write unit tests for arithmetic edge cases
    - Cover half-up rounding at exact .5 boundaries, the 2^64 - 1 overflow `RangeError`, a `baseShift` of 0, and a worked `baseShift` example with timescales 90000 and 48000.
    - Verify `baseShift` adds no quantization error.
    - _Requirements: 4.4, 4.7, 4.8, 4.9, 4.10_

- [x] 5. Checkpoint - Parsers and arithmetic
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. TimelineRecipe schema and Recipe_Extractor
  - [x] 6.1 Implement the recipe schema, `normalizeRecipe`, and `canonicalRecipeJson`
    - In `src/recipe/`, define `TimelineRecipe` (`schemaVersion`, `recipeVersion`, `faultExperiment`, `donorId`, `baseShift`, per-track `tickBoundaries` and `timescale`, per-segment `extinf`, `sampleDurationTotal`, `discontinuity`, `gap`, and optional `f3 { offset, drift }`).
    - Implement `normalizeRecipe(unknown)` that rejects unknown fields and unknown major `schemaVersion` with a `RecipeError` naming the field or version. Reduce all rationals to lowest terms.
    - Implement `canonicalRecipeJson` with stable key order and `BigInt` serialized as decimal strings, so logically equal recipes produce byte-identical JSON.
    - Normalizing twice must equal normalizing once.
    - _Requirements: 5.1, 5.3, 5.4, 5.5_

  - [x] 6.2 Implement `extractRecipe` and `publicTimingDisclosure`
    - Define `ParsedCustomerStream` as an input built only from box headers, timing boxes (`mdhd`, `tfhd`, `tfdt`, `trun`, `trex`), and playlist tags. Skip `mdat` payload bytes, `udta`, `meta`, filenames, and URIs.
    - Return a `RecipeError` naming the missing item when a required `tfdt` or `EXTINF` is missing for the selected Fault_Experiment.
    - Record the `baseShift` computed by Timeline_Arithmetic for F3 offset and drift (0 when none is needed).
    - Implement `publicTimingDisclosure(recipe)`, listing every timing value that would leave the sender machine, including `baseShift`.
    - _Requirements: 5.2, 5.6, 5.7, 5.8, 14.8_

  - [ ]* 6.3 Write unit tests for the recipe module
    - Cover unknown-field and unknown-version rejection, key-order and rational-form equivalence, missing-`tfdt` errors, and extraction from `sample-confidential-board` (the +112500 tick jump at timescale 90000).
    - _Requirements: 5.2, 5.4, 5.5, 5.6_

- [x] 7. DonorTemplate loading and the Grafter
  - [x] 7.1 Implement `loadDonorTemplate`
    - In `src/donor/`, accept the already-read manifest JSON and donor bytes. Read only the `donors` section.
    - Return `UnknownDonorError` for a `samples` entry or unknown ID. Recompute SHA-256 for the init segment and each segment `mdat`, and return `DonorIntegrityError` naming the file on mismatch. Do no I/O.
    - _Requirements: 6.2, 6.3, 6.4_

  - [x] 7.2 Implement `graftGhostStream`
    - Implement `graftGhostStream(recipe, donor)` with exactly these two inputs in `src/graft.ts`. Re-check donor hashes at graft time.
    - Copy each output `mdat` payload byte-for-byte from the donor. Regenerate `moof`, `traf`, `tfhd`, `tfdt`, and `trun` from recipe values using the serializer.
    - Regenerate the playlist from the allowlisted tag set with donor-relative URIs (`init.mp4`, `s1.m4s`, and so on).
    - Quantize `tfdt` to the donor track timescale and record per-segment `quantizationErrors`. Subtract one Common_Origin and add the recipe `baseShift` to all tracks.
    - Return typed errors: `SegmentCountMismatchError` (both counts), `WrongDonorForFaultError` (F3 requires `donor-av-beat`), and `BaseShiftTooSmallError` (naming the required minimum, also when `baseShift` is not a multiple of `1/gcd(timescales)`).
    - The same inputs twice must yield byte-identical output. Import no telemetry, comparator, extractor, or customer-parsing module.
    - _Requirements: 6.1, 6.4, 6.6, 6.7, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 10.6, 10.9_

  - [x] 7.3 Add the import-graph invariant test
    - Add `packages/core/tests/import-graph.test.ts`, which statically scans every file under `src/` and fails if:
      - `graft.ts` imports a telemetry, comparator, recipe-extractor, or customer-parsing module.
      - Any Core file imports `@ghost-stream/web`, `node:*`, or a DOM global type.
      - `pack.ts` imports anything from `@ghost-stream/web`.
    - The test scans only the files that exist, so it also covers `pack.ts` once that file is written.
    - This is an invariant gate, so it is a required task.
    - _Requirements: 6.5, 16.10, 6.1_

  - [ ]* 7.4 Write unit tests for the Grafter
    - Cover donor-integrity failure on a flipped byte, `samples` ID rejection, determinism (two runs byte-identical), segment-count mismatch, and `mdat` hash equality against the manifest for `donor-video-2s`.
    - _Requirements: 6.3, 6.4, 7.1, 7.6, 7.7_

- [x] 8. F1-F5 presets, A/V analysis, and Patch_Engine
  - [x] 8.1 Implement the F1 and F2 presets and analyses
    - `presets/f1.ts`: `buildF1Recipe()` for `donor-video-2s` with `tfdt` starts 0, 3.25, 5.25, 7.25 s and no discontinuity. `analyzeF1Hole()` reports the `[2.00, 3.25)` hole of 1.25 s tagged `structural`.
    - `presets/f2.ts`: `buildF2Recipe(idx)` emits `#EXT-X-GAP` while the segment file stays present. `buildF2CounterExampleRecipe(idx)` omits the segment file and emits no `GAP` tag. `GhostStreamOutput` must be able to represent an omitted segment.
    - _Requirements: 8.1, 8.2, 8.3, 9.1, 9.4_

  - [x] 8.2 Implement the F3 preset and `analyzeAvDelta`
    - `presets/f3.ts`: `buildF3Recipe(offset, drift)` for `donor-av-beat`. Audio `tfdt` shifts by `offset + drift x k`, where both values are signed rationals and may be negative. Video stays unchanged relative to Common_Origin.
    - Call `computeCommonOriginAndBaseShift` so that one joint `baseShift` is recorded in the recipe whenever a negative value would otherwise occur. Never normalize audio and video independently.
    - `analyzeAvDelta(output)` returns the signed rational AV_Delta per segment (`structural` layer). It must equal `offset + drift x k` regardless of `baseShift`.
    - _Requirements: 10.1, 10.2, 10.3, 10.6, 10.7, 10.8, 10.11, 4.8_

  - [x] 8.3 Implement the F4 and F5 presets and analyses
    - `presets/f4.ts`: `buildF4Recipe(extinfOverrides, mediaDurationOverrides)` sets `EXTINF` and `trun` duration sums independently. `analyzeBounds()` returns the cumulative playlist bounds and cumulative media bounds per segment (`structural`).
    - `presets/f5.ts`: `buildF5AbsorbedJumpRecipe()` (+30.0 s) and `buildF5BoundaryRecipe()` (+2.00 s, equal to the segment duration), both on `donor-video-2s` with no discontinuity tag.
    - _Requirements: 11.1, 11.2, 12.1, 12.2_

  - [x] 8.4 Implement `applyCandidatePatch` and the presets barrel
    - Create `presets/index.ts` exporting all presets, including a `builtInPresets` list used by the Hash_Codec.
    - `src/patch.ts`: one single-variable transform per experiment. F1 and F5 insert one `#EXT-X-DISCONTINUITY` before the target segment. F2 removes one `#EXT-X-GAP`. F3 sets the audio offset so AV_Delta is 0 for the targeted segments, leaving video, `mdat`, and `baseShift` unchanged. F4 corrects one `EXTINF`.
    - Return `{ output, diff: { field, before, after } }`. Applying a patch to an already patched output returns the input unchanged (idempotent). Return `PatchError` naming the target for a nonexistent segment, track, or tag.
    - All non-target tracks, non-target segments, and `mdat` bytes stay byte-identical.
    - _Requirements: 8.4, 9.3, 10.5, 11.1, 13.1, 13.2, 13.3, 13.4, 13.5_

  - [x] 8.5 Write property test P5: candidate patch idempotence and isolation
    - **Property 5: Candidate patch idempotence and isolation**
    - File: `packages/core/tests/pbt/p5-patch-idempotence.test.ts`. Use `fast-check` with `numRuns >= 100`. Tag the test `Feature: ghost-stream, Property 5`.
    - Generate `GhostStreamOutput` values by grafting the F1-F5 preset recipes (with randomized target indices and F3 offset and drift) onto the matching donors, then apply the applicable patch.
    - Assert that patching twice equals patching once, and that the byte-level and field-level diff is limited to the single targeted field.
    - Assert that non-target tracks, non-target segments, and all `mdat` bytes are byte-identical, and that the structured diff lists exactly one changed field.
    - On failure, surface the `fast-check` seed and shrunk counterexample.
    - **Validates: Requirements 28.1, 28.2, 28.3, 28.4, 28.5, 28.6, 13.1, 13.2, 13.3, 13.4**

  - [x] 8.6 Write property test P6: A/V offset and drift invariance
    - **Property 6: A/V offset and drift invariance**
    - File: `packages/core/tests/pbt/p6-av-delta-invariance.test.ts`. Use `fast-check` with `numRuns >= 100`. Tag the test `Feature: ghost-stream, Property 6`.
    - Use timescale pairs including 90000 and 48000 and signed rational offset, drift, and shift `d`, including values that make unshifted audio `tfdt` negative.
    - Assert that shifting all tracks by `d` leaves every AV_Delta unchanged, that shifting only audio changes AV_Delta by exactly `+d`, and that shifting only video changes it by exactly `-d`.
    - Assert that consecutive AV_Delta differences equal the drift.
    - Assert that every output `tfdt` of every track is at least 0. Assert that `baseShift` is identical across tracks, is the smallest integer multiple of `1/gcd(timescales)` seconds that makes all outputs non-negative, and is 0 when none is negative.
    - Assert that AV_Delta after `baseShift` equals `offset + drift x k` exactly.
    - On failure, surface the `fast-check` seed and shrunk counterexample.
    - **Validates: Requirements 29.1, 29.2, 29.3, 29.4, 29.5, 29.6, 29.7, 29.8, 29.9, 1.9, 4.5, 4.8, 4.9, 4.10, 7.4, 7.5, 10.1, 10.2, 10.3, 10.5, 10.7, 10.8, 10.9, 10.11**

  - [ ]* 8.7 Write unit tests for presets and patches
    - Assert the exact F1 values (`0, 3.25, 5.25, 7.25` and the `[2.00, 3.25)` hole) and the single `#EXT-X-DISCONTINUITY` patch diff.
    - Assert the F2 phantom-gap vs missing-segment pair, the F4 bounds divergence, the F5 +30.0 s and +2.00 s recipes, and `PatchError` for a nonexistent target.
    - Assert the F3 negative-offset case yields a non-zero `baseShift` and a signed AV_Delta.
    - _Requirements: 8.1, 8.2, 8.4, 9.1, 9.3, 9.4, 10.7, 11.2, 12.1, 12.2, 13.5_

- [x] 9. Checkpoint - Recipe, Grafter, presets, and patches
  - Ensure all tests pass, ask the user if questions arise.

- [x] 10. Media Provenance verification
  - [x] 10.1 Implement `verifyProvenance`
    - In `src/provenance.ts`, implement these check families:
      - SHA-256 of every output `mdat` against the manifest `mdatSha256`.
      - Byte-for-byte comparison of the supplied playlists and init segments with a fresh regeneration from recipe and donor.
      - A box and string scan for boxes outside the allowlist (including `udta` and `meta`) and for filenames and URLs in generated logs.
    - Return a `MediaProvenanceReport` with per-check `{ file, check, pass }`, overall `pass` or `fail` listing every failing file and check, the Public_Timing_Disclosure, the `baseShift` in rational seconds plus per-track ticks, and fixed wording that uses the term "Media Provenance Report" and states it is not a cryptographic proof against timing side channels.
    - Identical inputs twice must yield byte-identical report JSON.
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8, 10.10, 13.6_

  - [x] 10.2 Write property test P2: media provenance and privacy invariance
    - **Property 2: Media provenance and privacy invariance**
    - File: `packages/core/tests/pbt/p2-privacy-invariance.test.ts`. Use `fast-check` with `numRuns >= 100`. Tag the test `Feature: ghost-stream, Property 2`.
    - Reuse `tests/helpers/fmp4-builder.ts`. Generate customer fixtures with a fixed timing structure but arbitrary `mdat` bytes, filenames, CDN domains, and `udta` and `meta` contents.
    - Assert that `extractRecipe` yields an identical canonical recipe, and that grafting onto a DonorTemplate yields per-segment `mdat` SHA-256 values equal to the manifest.
    - Assert that none of the injected filenames, CDN domains, or private box contents appears as a byte substring of the output, and that `verifyProvenance` returns overall `pass`.
    - On failure, surface the `fast-check` seed and shrunk counterexample.
    - **Validates: Requirements 25.1, 25.2, 25.3, 25.4, 25.5, 25.6, 5.2, 6.1, 6.2, 6.3, 6.4, 6.6, 6.7, 7.1, 7.7, 14.1, 14.2, 14.3, 14.5, 14.7, 14.8**

  - [ ]* 10.3 Write unit tests for provenance failure modes
    - Cover a tampered `mdat` byte, an injected `udta` box, an injected URL in a log, a mismatched playlist, and report determinism.
    - Assert that `baseShift` appears in the report and the disclosure.
    - _Requirements: 14.3, 14.4, 14.5, 14.7, 14.8, 10.10_

- [x] 11. Hash_Codec
  - [x] 11.1 Implement `encodeRecipe` and `decodeHash`
    - In `src/hash-codec.ts`, encode a recipe that equals a built-in preset as a compact short code naming the preset and its version.
    - Otherwise encode `canonicalRecipeJson` as a versioned, URL-safe base64url string. Return `exceeds-budget` above 2048 characters, directing the user to the Repro_Pack.
    - `decodeHash` always returns `normalizeRecipe` output, or `HashDecodeError` (`malformed`, `truncated`, `unknown-version`). It never starts playback on error.
    - The same recipe twice must yield byte-identical strings.
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7_

  - [ ]* 11.2 Write unit tests for the Hash_Codec
    - Cover preset short codes, the budget boundary at 2048 characters, truncated and unknown-version hashes, and byte-identical re-encoding.
    - _Requirements: 15.1, 15.3, 15.6, 15.7_

- [x] 12. Pack_Builder, classic-script launcher, and injectable runtimeBundle
  - [x] 12.1 Implement the `launcher.html` generator and launcher decoder
    - Generate one static HTML file with:
      - A classic inline `<script>` (no `type="module"`, no `import`) that defines `window.__GHOST_PACK__ = { recipe, playlists, segments (base64) }`.
      - Classic `<script src="runtime/...">` tags with relative paths, emitted only when a `runtimeBundle` is supplied.
      - A final classic script that hydrates the in-memory Virtual_FS with `atob`, installs an in-memory loader, and boots `window.Hls`.
    - Use no `fetch(`, no `XMLHttpRequest`, and no `http:`, `https:`, or `file:` script sources.
    - When no `runtimeBundle` is supplied, show the local diagnostic "player runtime not bundled" and add no `<script src>`.
    - Add `decodeLauncherSegments(html)`, used later by the verifier and `extractPack`.
    - _Requirements: 16.5, 16.8, 16.13_

  - [x] 12.2 Implement `buildPack`
    - In `src/pack.ts`, build the ZIP with `fflate` from the recipe, the broken and patched `GhostStreamOutput` pair, the report, the Sender_Expectation, and the optional `runtimeBundle?: Record<string, Uint8Array>`.
    - Contents: broken and patched playlists, all segments, canonical recipe JSON, report JSON, a Sender_Expectation section kept separate from the recipe, `pack-manifest.json`, and `launcher.html`. Add one `runtime/<key>` entry per `runtimeBundle` entry.
    - Write entries in sorted path order (the `runtime/` entries by key, independent of insertion order), with a fixed mtime independent of `TZ` and a fixed compression level.
    - Record `"runtime": {"bundled": false, "files": []}` when the bundle is omitted. Otherwise record `bundled: true` with files listed by sorted path, byte size, and SHA-256.
    - Treat `runtimeBundle` bytes as opaque. Import nothing from `@ghost-stream/web`.
    - _Requirements: 16.1, 16.2, 16.3, 16.7, 16.8, 16.9, 16.10_

  - [x] 12.3 Implement `extractPack`
    - Read a ZIP and return the recipe and the `runtime/` entries (`{}` when `bundled: false`).
    - Reject with a typed `PackAllowlistError` naming the entry for: an entry outside the fixed pack paths and `runtime/*`, an `mdat` hash that does not match the manifest, or a `launcher.html` whose embedded donor segment bytes differ from the matching segment entry (use `decodeLauncherSegments`).
    - Rebuilding from the extracted recipe and runtime entries must reproduce the original ZIP byte-for-byte.
    - _Requirements: 16.4, 16.6_

  - [x] 12.4 Add the launcher embedded-segment check to `verifyProvenance`
    - Extend `src/provenance.ts` so that when `launcherHtml` is supplied, each base64 segment embedded in `launcher.html` is decoded and compared byte-for-byte with the matching segment and the donor manifest `mdatSha256`.
    - Record the result as an additional per-file check in the report.
    - _Requirements: 14.9, 16.6_

  - [x] 12.5 Write property test P3: recipe normalization, hash round trip, and ZIP idempotence
    - **Property 3: Recipe normalization, hash round trip, and ZIP idempotence**
    - File: `packages/core/tests/pbt/p3-recipe-hash-zip.test.ts`. Use `fast-check` with `numRuns >= 100`. Tag the test `Feature: ghost-stream, Property 3`.
    - Use a small fixed deterministic stub `runtimeBundle` (short byte arrays) and import nothing from `@ghost-stream/web`.
    - Assert that normalizing twice equals normalizing once, and that logically equivalent recipes (key order, equal rationals in different forms) give byte-identical canonical JSON.
    - Assert that `decodeHash(encodeRecipe(r))` equals the normalized recipe.
    - Assert that building the ZIP twice gives byte-identical bytes, including across different `TZ` values.
    - Assert that building with the `runtimeBundle` omitted twice gives byte-identical ZIPs with no `runtime/` entry and `"bundled": false`.
    - Assert that every permutation of `runtimeBundle` key insertion order gives a byte-identical ZIP.
    - Assert that extracting the recipe and `runtime/` entries, then rebuilding with them, reproduces the original ZIP byte-for-byte.
    - On failure, surface the `fast-check` seed and shrunk counterexample.
    - **Validates: Requirements 26.1, 26.2, 26.3, 26.4, 26.5, 26.6, 26.7, 26.8, 26.9, 26.10, 5.1, 5.3, 5.4, 5.5, 15.1, 15.2, 15.4, 15.5, 15.7, 16.1, 16.2, 16.3, 16.4, 16.8, 16.9, 16.10**

  - [x] 12.6 Add the launcher static-shape invariant test
    - Add `packages/core/tests/launcher-static.test.ts`. It checks the bytes of generated launchers, with and without a `runtimeBundle`, and finds no `type="module"`, no ES `import` statement or `import()`, no `fetch(`, no `XMLHttpRequest`, and no `<script src>` starting with `http:`, `https:`, or `file:`.
    - This is an invariant gate, so it is a required task.
    - _Requirements: 16.5, 16.8, 16.13_

  - [ ]* 12.7 Write unit tests for Pack_Builder
    - Cover the exact pack file list, `pack-manifest.json` for bundled and unbundled cases, rejection of a non-allowlisted ZIP entry, a mismatched embedded launcher segment, and a hash-mismatched `mdat`.
    - _Requirements: 16.1, 16.6, 16.8, 16.9_

- [x] 13. Issue_Generator and Core public API
  - [x] 13.1 Implement `renderIssueMarkdown`
    - In `src/issue.ts`, follow the `hls.js` bug report template sections. Include the exact `hls.js` version, player config, recipe link, observed frame and buffer trace, and the Candidate_Patch diff.
    - Prefix every evidence item with its Evidence_Layer. When no `player` or `observable` evidence exists, use a template branch that states "structurally present and not observed" and never emits the word "reproduced".
    - Include no customer filename, CDN URL, or media byte. Output must be a pure function with byte-identical results for equal input.
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5, 17.6_

  - [ ]* 13.2 Write unit tests for Issue_Generator
    - Cover evidence-layer labels, the absence of "reproduced" without player evidence, the presence of "reproduced" with matching player evidence, and byte-identical re-render.
    - _Requirements: 17.3, 17.4, 17.6_

  - [x] 13.3 Finalize the Core public API and build
    - Export the public surface from `src/index.ts`: parsers, serializers, arithmetic, recipe, donor, grafter, presets, patch, provenance, hash codec, pack, issue, and error types.
    - Make `pnpm --filter @ghost-stream/core build` emit `dist/` with `strict` TypeScript so the web and MCP packages can consume it.
    - Keep the existing version constant export.
    - _Requirements: 30.3, 30.6_

- [x] 14. Checkpoint - Core complete
  - Ensure all tests pass, ask the user if questions arise. This covers `pnpm test:pbt` (P1-P6) and `pnpm test` for Core.

- [x] 15. Web foundations: build, assets, Virtual_FS, runtimes, telemetry, Comparator
  - [x] 15.1 Set up the web project
    - Add `vite.config.ts` (React plugin, `@tailwindcss/vite`), `tsconfig.json` (`strict`, extends the base), `index.html`, `src/main.tsx`, and a Tailwind entry stylesheet with the Obsidian theme tokens (crimson and cyan accents).
    - Add `vitest` and `happy-dom` as devDependencies. Replace the placeholder `test` script with `vitest run --passWithNoTests`.
    - Ensure `vite build` outputs a fully static `packages/web/dist` with no backend and no API key.
    - Expose the donor assets (`donor-video-2s`, `donor-av-beat`, `sample-confidential-board`, `manifest.json`) as bundled static assets.
    - Expose both pinned classic-script builds (`hls.js` 1.7.4 and the `hls-v16` alias for 1.6.13 `hls.min.js`) as same-origin bundled assets, for example via Vite `?url` or `?raw` imports.
    - _Requirements: 19.6, 20.1, 16.11, 30.3, 30.7_

  - [x] 15.2 Implement the web asset and donor loader
    - Load `manifest.json` and donor bytes from bundled assets and build DonorTemplates with `loadDonorTemplate` from Core. Surface typed errors.
    - At startup, build the built-in F1 `GhostStreamOutput` (`buildF1Recipe` on `donor-video-2s`) and load `sample-confidential-board` into a Virtual_FS, so the initial view is ready without further interaction.
    - Expose a loader for the runtime file bytes, returning a typed `runtime-not-bundled` result when unavailable.
    - _Requirements: 18.2, 18.8, 16.12, 6.2_

  - [x] 15.3 Implement the Virtual_FS and Virtual_Loader
    - In `packages/web/src/virtual-fs/`, implement `VirtualFS = Map<string, Uint8Array>` and `normalizeToVfsPath`, which strips scheme and host from absolute `http` and `https` URIs and resolves by path only.
    - Implement a `VirtualLoader` as a custom `hls.js` Loader. A present URI succeeds from memory. An absent URI fails locally with a diagnostic naming the missing URI and issues no `fetch` or `XMLHttpRequest`.
    - Each player gets its own loader instance (a factory per player).
    - _Requirements: 19.1, 19.2, 19.3, 20.3_

  - [x] 15.4 Implement pinned runtime wrappers and independent player sessions
    - Add `runtime-1613.ts` (importing the `hls-v16` alias) and `runtime-174.ts` (importing `hls.js`), each asserting `Hls.version` equals `1.6.13` or `1.7.4` at construction and showing an error on mismatch.
    - `createPlayerSession(runtime, vfs)` builds a fresh `Hls` instance, a fresh media element, and a fresh Virtual_Loader. Handlers close over their own session only, so no code calls `seek()` or sets `currentTime` in response to another player's state.
    - A runtime switch destroys the previous `Hls` instance and clears its telemetry buffers before the next measurement.
    - _Requirements: 20.1, 20.2, 20.3, 20.4, 20.5, 11.7_

  - [x] 15.5 Implement the Telemetry_Collector and the cross-origin request counter
    - Record `requestVideoFrameCallback` `mediaTime` and `presentationTime`, `waiting` events, `buffered` ranges, `timestampOffset`, `hls.js` events (including `fragGap`), and loader errors. Each record gets a timestamp, the runtime version, and exactly one Evidence_Layer (`structural`, `player`, or `observable`).
    - When `requestVideoFrameCallback` is unavailable, mark the `observable` layer `unavailable` and keep recording `player`.
    - Provide a "reproduced" decision helper that returns true only when a `player` or `observable` record matches the fault signature. Otherwise it returns the label `structurally present, not observed`.
    - Implement the cross-origin request counter from `PerformanceResourceTiming` entries.
    - Telemetry is never written into a recipe, the Grafter input, or Ghost_Stream_Output.
    - _Requirements: 21.1, 21.2, 21.3, 21.4, 21.5, 21.6, 19.4, 20.6, 8.5, 8.6_

  - [x] 15.6 Implement the Comparator
    - The Comparator is the only module that receives both a Sender_Expectation and live telemetry. Compute the first divergence with Evidence_Layer, runtime version, and time. Otherwise state that observations match for the measured layers.
    - The Grafter and Core must not import this module.
    - _Requirements: 22.5, 22.6, 21.5_

  - [x]* 15.7 Write unit tests for web foundations
    - Cover Virtual_Loader present and absent URIs (no network call on absent), absolute-URL path resolution, `Hls.version` assertion, the single-layer tag on every record, `observable` unavailable handling, the "reproduced" gating helper, and Comparator divergence and match output.
    - _Requirements: 19.1, 19.2, 19.3, 20.2, 21.3, 21.4, 21.6, 22.5, 22.6_

- [x] 16. Sender mode Workbench
  - [x] 16.1 Build the app shell and three-chamber layout
    - Render a crimson quarantine chamber on the left, an interactive timeline graft conduit in the center, and a cyan donor chamber on the right.
    - Add a mode router that distinguishes sender mode from recipient mode (a URL hash or ZIP selects recipient mode), the runtime switcher, and the cross-origin request counter display.
    - _Requirements: 18.1, 19.4, 20.1_

  - [x] 16.2 Implement source loading into the Virtual_FS
    - Built-in sample: load `sample-confidential-board` (labeled "CONFIDENTIAL Q4 BOARD") from bundled static assets.
    - Local folder drop: read files into the Virtual_FS only, with no upload and no network request.
    - On initial load, place the sample and the F1 `GhostStreamOutput` (from the built-in F1 preset and `donor-video-2s`) in the Virtual_FS.
    - _Requirements: 18.2, 18.3, 18.8, 19.1_

  - [x] 16.3 Implement the Instant_Comparison and "Play comparison" control
    - Show an enabled "Play comparison" control in the initial view with no prerequisite interaction.
    - One activation plays CONFIDENTIAL Q4 BOARD on the left and the "Ghost Donor" F1 output on the right, as two separate `hls.js` instances with separate media elements and Virtual_Loaders. No programmatic seek links the two players.
    - Do not require Public_Timing_Disclosure confirmation. Keep the cross-origin counter at zero and tag all telemetry by Evidence_Layer.
    - Label F1 "reproduced" only when the gating helper matches a recorded `player` or `observable` record, and otherwise `structurally present, not observed`.
    - _Requirements: 18.9, 18.11, 18.12, 20.3, 20.4, 8.5, 8.6, 21.4_

  - [x] 16.4 Implement the timeline graft conduit
    - Render three lanes per segment: playlist expected (cumulative `EXTINF`), container sampled (`tfdt` and sample durations), and player presented (`mediaTime`).
    - Source structural lanes from Core analyses and the presented lane from the Telemetry_Collector. Show an empty presented lane when no observation exists.
    - _Requirements: 18.4, 21.2_

  - [x] 16.5 Implement the Fault_Experiment panel
    - Offer F1-F5 selection. For the selected experiment, show the structural findings, the Candidate_Patch diff, and the Public_Timing_Disclosure, all viewable without confirming the disclosure.
    - List which Evidence_Layers have recorded data and which have none.
    - Show the `structurally present, not observed` label per runtime until player or observable evidence exists.
    - _Requirements: 18.5, 18.7, 8.2, 8.4, 8.6_

  - [x] 16.6 Implement the F2, F4, and F5 experiment views
    - F2: play the phantom-gap and missing-segment cases side by side. Show the `fragGap` event and absence of a loader request for the phantom case, and the loader diagnostic and error event for the missing case.
    - F4: run a cold-seek trial on a fresh player and a warm-seek trial on a player that has parsed all segments, with the seek target derived from the recipe and recorded as a stimulus event. Show the selected segment sequence number and first presented frame `mediaTime` side by side, and mark them divergent only when values differ.
    - F5: run both Pinned_Runtimes in independent players on the same output. Show `buffered`, `timestampOffset`, events, and `mediaTime` per runtime, pair F5 with F1 as its negative control, label a jump `absorbed` when no buffered hole is recorded, and present the `>` vs `>=` threshold claim as a hypothesis until evidence supports it.
    - _Requirements: 9.2, 9.5, 9.6, 11.3, 11.4, 11.5, 11.6, 11.7, 12.3, 12.4, 12.5, 12.6, 20.3_

  - [x] 16.7 Implement the disclosure gate and export actions
    - Implement a small reducer with the states `unconfirmed` and `confirmed`. Only the three export actions (URL hash copy, ZIP download, GitHub Issue Markdown) read this state. Playback, the conduit, and the evidence view never read it.
    - URL hash copy uses `encodeRecipe`, and shows a redirect to ZIP export on `exceeds-budget`.
    - ZIP download passes the real Pinned_Runtimes classic-script bytes as `runtimeBundle`. If they are unavailable, refuse with the typed `runtime-not-bundled` error and export nothing.
    - The Issue Markdown action uses `renderIssueMarkdown` with recorded telemetry, runtime versions, and the patch diff.
    - _Requirements: 18.5, 18.6, 18.10, 16.11, 16.12, 15.3, 17.1, 17.2_

  - [x]* 16.8 Write unit tests for sender-mode state
    - Assert that exports are disabled while unconfirmed and enabled after confirmation. Assert that playback and evidence controls are enabled in both states.
    - Assert that "Play comparison" is enabled at first render. Assert the `runtime-not-bundled` refusal and the "reproduced" label gating.
    - _Requirements: 18.6, 18.8, 18.10, 18.12, 16.12_

  - [ ]* 16.9 Write browser tests for launcher and zero-network
    - Add an automated Chromium (Playwright) test that opens an exported `launcher.html` from a `file://` URL, starts playback, records zero network requests, and shows no console CORS error.
    - Add a test that loads the Workbench, plays the Instant_Comparison, exports a ZIP, and asserts the cross-origin counter reads zero.
    - _Requirements: 16.14, 19.5, 18.11_

- [x] 17. Recipient blind replay
  - [x] 17.1 Implement recipient entry and the blind-replay state machine
    - Open from a URL hash (`decodeHash`) or a ZIP (`extractPack`). On a decode error, show the typed error and do not start playback.
    - Load only the recipe and Ghost_Stream_Output. Keep the Sender_Expectation out of component props, state, and DOM until the `revealing` transition. The states are `loading`, `replaying`, `revealing`, and `compared`.
    - _Requirements: 22.1, 22.2, 15.6, 16.6_

  - [x] 17.2 Implement replay, reveal, and comparison
    - On start, play the broken and the patched stream in independent `hls.js` instances. Record `mediaTime`, `buffered` holes, and `hls.js` events per Evidence_Layer.
    - After both replays complete, load and reveal the Sender_Expectation and run the Comparator. Highlight the first divergence with its layer, runtime version, and time, or state that the observations match.
    - Show the single-variable Candidate_Patch diff next to the measured difference.
    - _Requirements: 22.3, 22.4, 22.5, 22.6, 22.7, 20.3, 21.5_

  - [x]* 17.3 Write unit tests for recipient mode
    - Assert that no Sender_Expectation value is in props, state, or DOM before reveal. Assert the state-machine order, the malformed-hash error path, and the patch-diff display after both replays.
    - _Requirements: 22.1, 22.2, 22.4, 22.7_

- [x] 18. Checkpoint - Web complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 19. Recipient MCP server
  - [x] 19.1 Set up MCP server wiring and donor loading
    - Add `@ghost-stream/donors` as a workspace dependency and a `vitest` devDependency in `packages/mcp-server/package.json`. Replace the placeholder `test` script with `vitest run --passWithNoTests`.
    - Add a donor loader using `node:fs` that reads the manifest and donor files and builds DonorTemplates through Core.
    - Use only `@ghost-stream/core` and `@modelcontextprotocol/sdk` for tool logic.
    - _Requirements: 23.7, 6.2_

  - [x] 19.2 Implement the three MCP tools over stdio
    - In `src/index.ts`, expose exactly `inspect_public_recipe` (pack path, recipe JSON, or URL hash), `graft_from_recipe` (recipe plus donor ID, returning file list, sizes, and SHA-256), and `verify_sanitization` (pack path, returning the Media_Provenance_Report).
    - Route every input through `normalizeRecipe`, `extractPack`, and `loadDonorTemplate`. Reject paths that are not `.zip` or `.json`, and packs that fail the allowlist, with a typed error that echoes no out-of-allowlist content or filename.
    - Build every response from a fixed field allowlist (recipe fields, report fields, hashes, counts) and cap each response at 64 KiB.
    - _Requirements: 23.1, 23.2, 23.3, 23.4, 23.5, 23.6_

  - [x]* 19.3 Write unit tests for the MCP tools
    - Assert the exact tool list, each success shape, rejection of non-`.zip` and non-`.json` paths, rejection of a pack with a non-allowlisted entry without echoing it, and the 64 KiB cap.
    - _Requirements: 23.1, 23.5, 23.6_

- [x] 20. CI and verify gates
  - [x] 20.1 Wire the test, build, and PBT gates
    - Add `scripts/check-pbt-suite.mjs`, which fails with a nonzero exit if any of the six property test files P1-P6 is missing from `packages/core/tests/pbt` or lacks its `Property N` tag or a `numRuns` of at least 100.
    - Change `packages/core/package.json` `test:pbt` to run the guard first, then `vitest run --dir tests/pbt`. Keep `test` running both the unit tests and the PBT suite.
    - Confirm the root `test`, `test:pbt`, and `build` scripts cover Core, web, and MCP with `strict` TypeScript. Keep `.kiro/hooks/pbt-on-core-save.json` working with the updated script.
    - _Requirements: 30.1, 30.2, 30.3_

  - [x] 20.2 Add the donors determinism and verify:kiroween checks
    - Add `scripts/check-donors-determinism.mjs`, which runs `pnpm donors:build` twice, hashes every generated file and `manifest.json`, and fails if they differ. Add a root script `verify:donors`.
    - Keep `scripts/verify-kiroween.mjs` passing. It requires the steering files, `LICENSE`, `README.md`, the manifest, and a `.kiro` that is not gitignored.
    - Assert in the Core build config that there is no `ffmpeg.wasm` dependency, and that the build runs offline with no API key.
    - _Requirements: 30.4, 30.5, 30.6, 30.7_

- [x] 21. Final checkpoint - Full gates
  - Ensure all tests pass, ask the user if questions arise. This covers `pnpm test`, `pnpm test:pbt`, `pnpm build`, and `pnpm verify:kiroween`.

- [ ] 22. Frankenstein Surgical Stage, X-Ray Spine & Kiro Chimera Lab Polish
  - [ ] 22.1 Overhaul theme tokens, typography scale, and header hierarchy
    - Update `packages/web/src/index.css` and `packages/web/src/ui/app-shell.tsx` to implement `.kiro/steering/ui-design.md`: surgical obsidian `#08090c` canvas (removing 32px graph-paper grid and sweeping CRT scanlines), spectral bio-teal `#2dd4bf`, arterial crimson `#f43f5e`, suture emerald `#34d399`, high-contrast `#f1f5f9` / `#94a3b8` text, 2 system font stacks with `tabular-nums`, sentence-case `<h1>`/`<h2>` headings (removing `.eyebrow` uppercase pre-heading kickers above section titles), and a `>= 13px` (`0.8125rem`) floor above the fold.
    - Update `VALUE_SENTENCE` in `app-shell.tsx` (and matching constant in `shell.test.tsx`) to direct, em-dash-free copy (`Reproduce confidential video bugs on a safe Ghost body without exposing a single frame.`), give the `Ghost Stream` wordmark primary `20px` bold visual weight on a compact single-row `<header>`, and relocate `<RuntimeSwitcher />` out of `<header>` into `ExperimentPanel`'s toolbar (keeping `[data-testid="runtime-1.7.4"]` and `[data-testid="runtime-1.6.13"]` mounted in `AppShell`).
    - Replace any `transition: all` with explicit property transitions (`160ms–220ms cubic-bezier(0.22, 1, 0.36, 1)`) and keep `@media (prefers-reduced-motion: reduce)`.
    - _Requirements: 31.1, 31.2, 20.1, 30.4_

  - [ ] 22.2 Wire bundled 16:9 darkroom posters & HUD overlays to Left and Right monitors
    - In `packages/web/src/ui/chamber-left.tsx`, import `../assets/art/confidential-boardroom.webp` and render `<img data-testid="art-confidential-poster" alt="" aria-hidden="true" />` (`pointer-events: none`) inside `video-slot-left` as the idle/staging `16:9` backdrop, smoothly transitioning to `opacity: 0` (`data-visible="false"`) whenever `engineView.left.phase` is actively playing/paused/ended so real MSE `<video>` frames are never obscured; layer a crisp **Corporate Confidential Broadcast HUD** (`INTERNAL LIVE · Q4 REVENUE BRIEFING`, `corp-live.internal` watermark) that pulses crimson when unpatched playback hits a buffered hole; keep `sample-label`, `seal-stamp`, `no-egress-badge`, `drop-zone`, and zero-upload folder loading intact.
    - In `packages/web/src/ui/chamber-right.tsx`, import `../assets/art/ghost-vessel.webp` and render `<img data-testid="art-ghost-poster" alt="" aria-hidden="true" />` (`pointer-events: none`) inside `video-slot-right` as the matching idle/staging `16:9` backdrop (fading to `opacity: 0` during active playback), paired with a **Spectral Ghost Calibration Reticle HUD** (`SYNTHETIC GHOST BODY · 0 PRIVATE PIXELS`), while keeping `donor-label`, `donor-public-label`, `chip-donor-id`, `chip-init-sha`, `chip-mdat-sha`, and `chip-segments` test hooks intact.
    - _Requirements: 31.3, 31.4, 18.1, 18.2, 18.3_

  - [ ] 22.3 Build the Frankenstein Surgical Suture Bridge SVG and horizontal 4-Vertebrae X-Ray Spine
    - In `packages/web/src/conduit/graft-conduit.tsx` and `packages/web/src/ui/conduit-center.tsx`, replace the tiny vertical pipe with an inline **Frankenstein Surgical Suture Bridge SVG** (`data-testid="surgical-suture-svg"`) sized to match the `16:9` monitor row height: upper crimson severed branch (`mdat`, `udta/meta`, `filenames`, `CDN URLs` blocked locally) and lower bio-teal spine branch (`EXTINF`, `tfdt`, `sample durations`, `discontinuity / gap flags`) displaying a crimson electrical fracture arc when `!patchApplied` and emerald cross-stitches (`╳─╳─╳`) when `patchApplied`. Wrap the detailed per-segment `SourceStrips` inside a collapsed-by-default `<details data-testid="conduit-inspector-drawer">` so all `conduit-*` DOM nodes stay queryable without stretching the opening viewport.
    - In `packages/web/src/ui/live-lanes.tsx`, render a full-width horizontal **4-Vertebrae X-Ray Timeline Spine** (`data-testid="xray-spine"`) across `0.0s — axisEndS` showing `Seg 1`–`Seg 4` vertebrae, real-time `left` and `right` `mediaTime` playhead needles driven strictly by `Telemetry_Collector`, the `[2.00, 3.25)` crimson fracture chasm when unpatched, and emerald cross-stitches when patched; wrap the detailed 4-lane readout rows (`lane-expected`, `lane-sampled`, `lane-buffered`, `lane-presented`) inside `<details data-testid="live-lanes-drawer">`.
    - _Requirements: 31.5, 31.6, 18.4, 21.2_

  - [ ] 22.4 Add 1-click Blind Replay entry and 3-Tab Studio with Chimera & Kiro MCP Lab
    - In `packages/web/src/export/disclosure-gate-panel.tsx`, add an `"Enter Recipient Blind Replay"` button (`data-testid="enter-blind-replay"`), disabled while `!gate.confirmed` and enabled once `gate.confirmed`, that encodes `active.recipe` via `encodeRecipe` and updates `window.location.hash` (dispatching `HashChangeEvent` if needed) so users transition directly into the 4-state `RecipientView` in one click (and can return via `back-to-sender`).
    - Create `packages/web/src/ui/chimera-kiro-lab.tsx` importing `../assets/art/chimera-spine.webp` (`data-testid="art-chimera-spine"`) as a `16:9` anatomical visual plate alongside (a) the **5-Organ Frankenstein Chimera Diagram** (`data-testid="chimera-diagram"`) whose organs highlight from live Workbench state, and (b) the **Live Kiro MCP Tool Preview** (`data-testid="kiro-mcp-preview"`) with interactive selector across `inspect_public_recipe`, `verify_sanitization`, and `graft_from_recipe` computed purely in memory via `@ghost-stream/core` on the active preset recipe and public donor, plus `.kiro/settings/mcp.json` reference and P1–P6 `fast-check` summary.
    - Refactor `packages/web/src/ui/experiment-panel.tsx` to place `<DisclosureGateSlot faultId={selected} />` prominently above a 3-tab ARIA `tablist` (`data-testid="studio-tabs"`: `tab-scenarios`, `tab-chimera-kiro`, `tab-provenance`), keeping inactive `tabpanel` elements mounted in the DOM with `hidden` so state and existing DOM queries remain deterministic, and integrating `<RuntimeSwitcher />` cleanly in `tab-scenarios` (with clear contextual callout for `F5`).
    - Also refine `packages/web/src/recipient/` styling (`recipient.css`, `view.tsx`, `stepper.tsx`) to match the upgraded Surgical Darkroom palette and typography while preserving all 4-state blind-replay invariants (`loading → replaying → revealing → compared`).
    - _Requirements: 31.7, 31.8, 18.5, 18.6, 18.7, 18.10, 22.1, 22.2_

  - [ ] 22.5 Update and expand Web UI tests for the Surgical Stage, Blind Replay entry, and Kiro Lab
    - Update `packages/web/src/__tests__/shell.test.tsx` for the updated em-dash-free `VALUE_SENTENCE` and verify `<RuntimeSwitcher />` is relocated out of `<header>` while remaining functional in the Workbench.
    - Add unit tests verifying: (a) `conduit-inspector-drawer` and `live-lanes-drawer` are collapsed by default while `surgical-suture-svg` and `xray-spine` reflect `patchApplied` state; (b) `enter-blind-replay` is disabled before confirming `Public_Timing_Disclosure` and switches `AppShell` into `recipient` mode once confirmed and clicked; (c) `studio-tabs` switches cleanly across `tab-scenarios`, `tab-chimera-kiro`, and `tab-provenance`, and `kiro-mcp-preview` renders deterministic `inspect_public_recipe`, `verify_sanitization`, and `graft_from_recipe` outputs with zero network calls; (d) `art-confidential-poster`, `art-ghost-poster`, and `art-chimera-spine` render bundled `.webp` asset URLs (`pointer-events: none`) and fade monitor posters out (`data-visible="false"`) once playback is active so MSE frames are never obscured.
    - _Requirements: 31.1, 31.2, 31.5, 31.6, 31.7, 31.8_

- [ ] 23. Final checkpoint - Surgical UI & Full Kiroween gates
  - Run `pnpm test`, `pnpm test:pbt`, `pnpm build`, `pnpm verify:donors`, and `pnpm verify:kiroween` and verify all five commands exit 0 with zero TypeScript errors and zero outbound requests.

## Notes

- Tasks marked with `*` are optional unit, integration, or browser tests and can be skipped for a faster MVP.
- The six property tests P1-P6 (tasks 4.4, 8.5, 8.6, 10.2, 12.5, and 2.5) are required and are never marked optional. Each runs at least 100 `fast-check` cases and reports its seed and shrunk counterexample on failure.
- Tasks 7.3 and 12.6 are required invariant gates (import graph, launcher static shape), not optional tests.
- Core performs no I/O. Hosts (Workbench, MCP server, test helpers) load manifest and donor bytes and hand Core values.
- Each task references the specific requirement clauses it satisfies for traceability. Checkpoints give incremental validation.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3"] },
    { "id": 2, "tasks": ["2.1", "3.1", "4.1"] },
    { "id": 3, "tasks": ["2.2", "3.2", "4.2"] },
    { "id": 4, "tasks": ["2.3", "3.3", "4.3"] },
    { "id": 5, "tasks": ["2.4", "2.5", "4.4", "4.5"] },
    { "id": 6, "tasks": ["5"] },
    { "id": 7, "tasks": ["6.1", "7.1"] },
    { "id": 8, "tasks": ["6.2", "7.2"] },
    { "id": 9, "tasks": ["6.3", "7.3", "7.4", "8.1", "8.2", "8.3"] },
    { "id": 10, "tasks": ["8.4", "8.7"] },
    { "id": 11, "tasks": ["8.5", "8.6"] },
    { "id": 12, "tasks": ["9"] },
    { "id": 13, "tasks": ["10.1", "11.1", "13.1"] },
    { "id": 14, "tasks": ["10.2", "10.3", "11.2", "12.1", "13.2"] },
    { "id": 15, "tasks": ["12.2"] },
    { "id": 16, "tasks": ["12.3", "12.4"] },
    { "id": 17, "tasks": ["12.5", "12.6", "12.7"] },
    { "id": 18, "tasks": ["13.3"] },
    { "id": 19, "tasks": ["14"] },
    { "id": 20, "tasks": ["15.1"] },
    { "id": 21, "tasks": ["15.2", "15.3", "15.5"] },
    { "id": 22, "tasks": ["15.4", "15.6"] },
    { "id": 23, "tasks": ["15.7", "16.1"] },
    { "id": 24, "tasks": ["16.2", "16.4"] },
    { "id": 25, "tasks": ["16.3"] },
    { "id": 26, "tasks": ["16.5"] },
    { "id": 27, "tasks": ["16.6"] },
    { "id": 28, "tasks": ["16.7"] },
    { "id": 29, "tasks": ["17.1"] },
    { "id": 30, "tasks": ["16.8", "17.2"] },
    { "id": 31, "tasks": ["16.9", "17.3"] },
    { "id": 32, "tasks": ["18"] },
    { "id": 33, "tasks": ["19.1"] },
    { "id": 34, "tasks": ["19.2"] },
    { "id": 35, "tasks": ["19.3"] },
    { "id": 36, "tasks": ["20.1"] },
    { "id": 37, "tasks": ["20.2"] },
    { "id": 38, "tasks": ["21"] },
    { "id": 39, "tasks": ["22.1"] },
    { "id": 40, "tasks": ["22.2", "22.3"] },
    { "id": 41, "tasks": ["22.4"] },
    { "id": 42, "tasks": ["22.5"] },
    { "id": 43, "tasks": ["23"] }
  ]
}
```

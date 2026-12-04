# Requirements Document

## Introduction

Ghost Stream is a privacy-preserving HLS/fMP4 timeline fault reproducer (Kiroween 2026, Frankenstein category). An enterprise customer who hits a playback bug on confidential footage cannot share the raw media, filenames, or CDN URLs. Ghost Stream extracts only the public timing structure of the faulty stream into a versioned `TimelineRecipe`, then grafts that structure onto a public synthetic blue-slate donor stream. The result is a deterministic reproducer that a recipient can blind-replay, audit through a Media Provenance Report, and test with single-variable candidate patches.

This document covers the complete final state:

- `@ghost-stream/core`: pure TypeScript library (ISO-BMFF and HLS parsing and rewriting, rational timeline arithmetic, recipe extraction, grafting, patches, provenance verification, URL hash codec, ZIP packager, issue generator, and the property-based test suite).
- `@ghost-stream/web`: the Obsidian Forensic Workbench (sender mode and recipient blind-replay mode).
- `@ghost-stream/mcp-server`: a stdio MCP server for recipients who use Kiro IDE.

### Existing Workspace Baseline

- `packages/donors/assets/manifest.json` (schemaVersion 1) already lists two public donors and one sample. `donor-video-2s` has 4 segments of 2.0 s, video timescale 1000, no audio. `donor-av-beat` has 4 segments of 1.92 s, video timescale 90000, with muxed H.264 and 48 kHz AAC. Each entry records `initSha256` and a per-segment `mdatSha256`. `sample-confidential-board` is listed under `samples`, not `donors`. Its video timescale is 90000 and its `s2` to `s4` `tfdt` values carry a +1.25 s (+112500 tick) jump. Its playlist contains no `#EXT-X-DISCONTINUITY`.
- `packages/core/src/index.ts` and `packages/mcp-server/src/index.ts` export only a version constant. `packages/core/package.json` already defines `test` (`vitest run`) and `test:pbt` (`vitest run --dir tests/pbt`).
- `packages/web/package.json` already pins `hls.js` 1.7.4 and the alias `hls-v16` as `hls.js` 1.6.13, plus React 19, Vite, Tailwind CSS 4, and `fflate`. No web source exists yet.
- `scripts/verify-kiroween.mjs` already checks that the steering files, `LICENSE`, `README.md`, and the donor manifest exist, and that `.kiro` is not gitignored.

### Scope Notes

- F3 is scoped to the muxed A/V donor `donor-av-beat`. A separate audio rendition would require splitting the muxed `mdat`, which would break the byte-for-byte donor `mdat` SHA-256 invariant. No demuxed donor exists in the manifest. A separate audio rendition is therefore out of scope until a demuxed public donor is added to the manifest.
- Recipients receive only the ghost stream. The original customer stream exists only on the sender machine.

## Glossary

- **Ghost_Stream_System**: The complete product made of Core, Workbench, and MCP_Server.
- **Core**: The `@ghost-stream/core` package. It has zero DOM dependencies.
- **ISOBMFF_Parser**: The Core component that parses ISO-BMFF boxes (`mdhd`, `moof`, `traf`, `tfhd`, `tfdt`, `trun`, `trex`, `mdat`, plus unknown boxes).
- **ISOBMFF_Serializer**: The Core component that writes a parsed ISO-BMFF structure back to bytes.
- **HLS_Parser**: The Core component that parses M3U8 playlists.
- **HLS_Generator**: The Core component that writes M3U8 playlists.
- **Timeline_Arithmetic**: The Core component that performs exact rational and BigInt time computation.
- **Recipe_Extractor**: The Core component that derives a `TimelineRecipe` from a customer stream.
- **Grafter**: The Core function `graftGhostStream`.
- **Patch_Engine**: The Core component that applies single-variable candidate patches.
- **Provenance_Verifier**: The Core component that produces and checks the Media Provenance Report.
- **Hash_Codec**: The Core component that encodes and decodes the shareable URL hash.
- **Pack_Builder**: The Core component that builds the Repro Pack ZIP with `fflate`. It accepts an optional `runtimeBundle` parameter and imports nothing from `@ghost-stream/web`.
- **runtimeBundle**: The optional Pack_Builder parameter `runtimeBundle?: Record<string, Uint8Array>`. Each key is a relative file path (without the `runtime/` prefix) and each value is the file bytes of a player runtime file. Core treats the bytes as opaque. The Workbench supplies the real Pinned_Runtimes bytes, and the PBT_Suite supplies a deterministic stub.
- **Launcher**: The single file `launcher.html` inside a Repro_Pack that plays the pack from a `file://` URL.
- **Issue_Generator**: The Core component that renders the GitHub Issue Markdown.
- **Comparator**: The component that compares sender expectation with recipient observation. It is the only consumer of original-stream playback observations.
- **PBT_Suite**: The `fast-check` property-based test suite in `packages/core/tests/pbt`.
- **Workbench**: The `@ghost-stream/web` application.
- **Virtual_FS**: An in-memory map from relative URI to bytes, used for all local playback.
- **Virtual_Loader**: The custom `hls.js` Loader that resolves every request from the Virtual_FS.
- **Telemetry_Collector**: The Workbench component that records player events and observations.
- **Blind_Replay_Session**: A recipient playback measurement during which sender expectation is not loaded into the page.
- **MCP_Server**: The `@ghost-stream/mcp-server` package.
- **TimelineRecipe**: A versioned, public, allowlist-only JSON description of timeline structure (segment durations, `EXTINF` values, per-track `tfdt` boundaries, flags such as `EXT-X-GAP`, and F3 offset and drift values). It contains no media bytes, filenames, or URLs.
- **DonorTemplate**: A public donor entry from the `donors` section of `packages/donors/assets/manifest.json`, together with its init segment and media segments. Entries under `samples` are not DonorTemplates.
- **Ghost_Stream_Output**: The playlists, init segment, and media segments that the Grafter produces.
- **Fault_Experiment**: One of F1 to F5.
- **Candidate_Patch**: A change to exactly one field of a Ghost_Stream_Output that is proposed as a fix for a Fault_Experiment.
- **Common_Origin**: The single rational time subtracted from every track of one stream.
- **baseShift**: A single non-negative rational time, in seconds, that is added to every track of one stream when a signed F3 offset or drift would otherwise produce a negative `tfdt`. It is the smallest integer multiple of 1/gcd(all track timescales) seconds that makes every output `tfdt` at least 0, and it is 0 when no output `tfdt` would be negative. Because baseShift is an integer tick count in every track timescale, it adds no Quantization_Error and leaves every AV_Delta unchanged.
- **Decode_Timeline**: The timeline defined by `tfdt` and DTS.
- **Presentation_Timeline**: The timeline defined by DTS plus composition offsets (PTS).
- **AV_Delta**: The signed rational value (first audio decode time minus first video decode time), after Common_Origin and baseShift handling. Because Common_Origin and baseShift apply equally to every track, they cancel in the difference.
- **Evidence_Layer**: One of `structural` (container and playlist), `player` (`hls.js` events, `buffered`, `timestampOffset`), or `observable` (`requestVideoFrameCallback` `mediaTime` or audio beat onset).
- **Media_Provenance_Report**: The audit output that holds per-segment output `mdat` SHA-256 values compared with the donor manifest, allowlist-regenerated playlist, init, and log checks, and a pre-export public timing disclosure.
- **Public_Timing_Disclosure**: The list of every timing value that leaves the sender machine, shown to the user and confirmed by the user before any export action (URL hash copy, ZIP download, GitHub Issue Markdown). Local playback and viewing do not require confirmation.
- **Repro_Pack**: The offline self-contained ZIP that carries a Ghost_Stream_Output pair, the report, a `pack-manifest.json`, the Launcher, and, when a runtimeBundle is supplied, the player runtime files under `runtime/`.
- **Instant_Comparison**: The built-in side-by-side playback of the `sample-confidential-board` stream (labeled "CONFIDENTIAL Q4 BOARD") and its F1 Ghost_Stream_Output built from the built-in F1 preset and `donor-video-2s` (labeled "Ghost Donor"). It is available without Public_Timing_Disclosure confirmation.
- **Pinned_Runtimes**: `hls.js` 1.6.13 and `hls.js` 1.7.4.
- **Sender_Expectation**: Structural predictions and sender-side observations stored in a Repro_Pack section that the Grafter never reads.
- **Quantization_Error**: The signed difference between an exact rational time and its tick-rounded output value, expressed in ticks of the output timescale.

## Requirements

### Requirement 1: Dual-Timeline ISO-BMFF Parsing

**User Story:** As a sender, I want the container timing parsed exactly, so that the recipe reflects the real decode and presentation timelines.

#### Acceptance Criteria

1. WHEN a byte buffer containing an fMP4 init segment is supplied, THE ISOBMFF_Parser SHALL return, for every track, the track ID, the `mdhd` timescale, and the `trex` defaults.
2. WHEN a byte buffer containing a media segment is supplied, THE ISOBMFF_Parser SHALL return every `moof` with every `traf`, each `tfhd`, each `tfdt`, and each `trun`, in file order.
3. WHEN a `tfdt` box of version 0 is parsed, THE ISOBMFF_Parser SHALL return the base media decode time as a `BigInt` from the 32-bit field.
4. WHEN a `tfdt` box of version 1 is parsed, THE ISOBMFF_Parser SHALL return the base media decode time as a `BigInt` from the 64-bit field with no precision loss up to 2^64 - 1.
5. WHEN a `trun` box is parsed, THE ISOBMFF_Parser SHALL return per-sample duration, size, flags, and composition offset, using `tfhd` and `trex` defaults for absent fields.
6. THE ISOBMFF_Parser SHALL expose both the Decode_Timeline and the Presentation_Timeline for every sample.
7. WHEN a segment contains multiple `traf` boxes or multiple `trun` boxes inside one `traf`, THE ISOBMFF_Parser SHALL return all of them with correct sample-to-`mdat` byte ranges.
8. IF a box declares a size that exceeds the remaining bytes, or a box nests deeper than 16 levels, or a required child box is missing, THEN THE ISOBMFF_Parser SHALL return a typed `ParseError` that carries the byte offset and box type.
9. WHEN a stream with multiple tracks is parsed, THE ISOBMFF_Parser SHALL report one Common_Origin for the stream, and SHALL NOT zero-normalize any individual track.

### Requirement 2: ISO-BMFF Serialization and Round Trip

**User Story:** As a developer, I want a serializer that mirrors the parser, so that the grafter can rewrite timing boxes without corrupting other boxes.

#### Acceptance Criteria

1. THE ISOBMFF_Serializer SHALL write a parsed segment structure back to bytes.
2. WHEN a structure is parsed, serialized, and parsed again, THE Core SHALL produce a structure equal to the first parse (round-trip property).
3. WHEN a segment is parsed and serialized without modification, THE ISOBMFF_Serializer SHALL produce bytes identical to the input.
4. WHEN the ISOBMFF_Serializer writes a `tfdt` box, THE ISOBMFF_Serializer SHALL use version 1 if the value exceeds 2^32 - 1, and otherwise SHALL preserve the original version.
5. WHEN a box with an unknown type is present, THE ISOBMFF_Serializer SHALL write the box bytes unchanged.

### Requirement 3: HLS Playlist Parsing, Generation, and Round Trip

**User Story:** As a developer, I want M3U8 parsing and generation, so that playlist-level faults can be extracted and reproduced.

#### Acceptance Criteria

1. WHEN a media playlist is supplied, THE HLS_Parser SHALL return the version, target duration, media sequence, playlist type, `EXT-X-MAP` URI, end-list flag, and an ordered segment list.
2. THE HLS_Parser SHALL return for each segment the `EXTINF` duration as an exact rational, the URI, and the presence of `EXT-X-DISCONTINUITY` and `EXT-X-GAP` tags immediately preceding the segment.
3. WHEN the HLS_Generator receives a parsed playlist, THE HLS_Generator SHALL write a playlist in a canonical form with `\n` line endings and a trailing newline.
4. FOR ALL valid playlists, parsing, then generating, then parsing SHALL produce a playlist equal to the first parse (round-trip property).
5. IF a playlist lacks `#EXTM3U` as the first line, or an `EXTINF` line has no following URI, THEN THE HLS_Parser SHALL return a typed error with the line number.
6. WHEN the HLS_Parser reads a tag that Ghost Stream does not model, THE HLS_Parser SHALL preserve the tag in order for a later generation step.

### Requirement 4: Common-Origin Rational and BigInt Timeline Arithmetic

**User Story:** As a sender, I want exact cross-timescale arithmetic, so that no rounding error hides or creates a timeline fault.

#### Acceptance Criteria

1. THE Timeline_Arithmetic SHALL represent every time value as a rational with `BigInt` numerator and denominator.
2. THE Timeline_Arithmetic SHALL represent every `tfdt` value as a `BigInt` tick count and a timescale.
3. WHEN a time is converted between timescales, THE Timeline_Arithmetic SHALL perform the conversion in rational form and SHALL quantize only at the output boundary.
4. WHEN a time is quantized, THE Timeline_Arithmetic SHALL round half up to the nearest tick and SHALL record the Quantization_Error.
5. WHEN a stream with N tracks is normalized, THE Timeline_Arithmetic SHALL subtract one Common_Origin and add one baseShift to every track, using the same Common_Origin value and the same baseShift value for every track.
6. THE Timeline_Arithmetic SHALL compute each segment boundary from the exact rational origin and duration, rather than by summing previously quantized durations.
7. IF a computed output tick count, after Common_Origin subtraction and baseShift addition, is negative or exceeds 2^64 - 1, THEN THE Timeline_Arithmetic SHALL return a typed range error.
8. WHEN a signed F3 offset or drift makes the tick count of any track negative before baseShift is added, THE Timeline_Arithmetic SHALL compute baseShift as the smallest integer multiple of 1/gcd(all track timescales) seconds that makes every output tick count of every track at least 0, and SHALL apply that one baseShift to all tracks jointly instead of returning the range error of criterion 7.
9. WHEN no output tick count of any track would be negative, THE Timeline_Arithmetic SHALL compute a baseShift of 0.
10. WHEN baseShift is added, THE Timeline_Arithmetic SHALL produce quantized output equal to the quantized unshifted value plus baseShift ticks in each track, so that baseShift adds no Quantization_Error and leaves every AV_Delta unchanged.

### Requirement 5: Versioned Public TimelineRecipe Extraction

**User Story:** As a sender, I want a public recipe extracted from my confidential stream, so that only timing structure leaves my machine.

#### Acceptance Criteria

1. THE Recipe_Extractor SHALL produce a `TimelineRecipe` that carries a `schemaVersion` and a `recipeVersion`.
2. WHEN a customer stream is supplied, THE Recipe_Extractor SHALL read only box headers, timing boxes (`mdhd`, `tfhd`, `tfdt`, `trun`, `trex`), and playlist tags, and SHALL skip `mdat` payload bytes, `udta`, `meta`, filenames, and URIs.
3. THE TimelineRecipe SHALL contain only allowlisted fields. The allowlisted fields are the donor ID, per-segment `EXTINF`, per-track tick boundaries and timescales, per-segment sample duration totals, discontinuity and gap flags, F3 offset and drift values, the `baseShift` value, and the Fault_Experiment identifier.
4. WHEN the same logical timing structure is supplied, THE Recipe_Extractor SHALL produce byte-identical canonical recipe JSON (stable key order, rationals in lowest terms).
5. WHEN a TimelineRecipe is parsed, THE Core SHALL reject unknown fields and unknown major `schemaVersion` values with a typed error that names the field or version.
6. IF the customer stream lacks a decodable `tfdt` or `EXTINF` needed by the selected Fault_Experiment, THEN THE Recipe_Extractor SHALL return a typed error that names the missing item.
7. WHEN the user starts an extraction, THE Recipe_Extractor SHALL produce the Public_Timing_Disclosure from the recipe fields, so that the Workbench can keep every export action disabled until the user confirms the disclosure (Requirement 18) while leaving local playback available.
8. WHEN the Recipe_Extractor or a preset builder produces a recipe whose F3 offset or drift requires a baseShift, THE Recipe_Extractor SHALL record the `baseShift` value computed by Timeline_Arithmetic (Requirement 4 criterion 8) in the recipe, and SHALL record 0 when no baseShift is required.

### Requirement 6: Physical Isolation of Customer Media in the Grafter

**User Story:** As a security reviewer, I want the generator to be physically unable to see customer media, so that leaks are structurally impossible.

#### Acceptance Criteria

1. THE Grafter SHALL accept exactly two inputs: one validated `TimelineRecipe` and one DonorTemplate.
2. THE Grafter SHALL load DonorTemplates only from the `donors` section of the manifest.
3. IF a DonorTemplate ID refers to an entry under `samples` or to an unknown ID, THEN THE Grafter SHALL return a typed error naming the ID.
4. IF the donor init segment SHA-256 or any donor segment `mdat` SHA-256 differs from the manifest value, THEN THE Grafter SHALL return a typed integrity error naming the file.
5. THE Core SHALL define the Grafter module so that the module imports no telemetry, comparator, extractor, or customer-parsing module (checked by an automated import-graph test).
6. THE Grafter SHALL read no player observation (`waiting`, `mediaTime` jump, `buffered` hole) as input.
7. THE Ghost_Stream_Output SHALL contain no customer filename, CDN URL, `udta` box, or `meta` box.

### Requirement 7: Ghost Stream Construction from Donor

**User Story:** As a sender, I want the grafted stream built from the donor payload with the recipe timing, so that the recipient sees the same timeline structure on public media.

#### Acceptance Criteria

1. WHEN the Grafter runs, THE Grafter SHALL copy every output `mdat` payload from the DonorTemplate byte-for-byte.
2. WHEN the Grafter runs, THE Grafter SHALL regenerate `moof`, `traf`, `tfhd`, `tfdt`, and `trun` boxes from the recipe values.
3. WHEN the Grafter runs, THE Grafter SHALL regenerate the playlist from an allowlist of tags (`EXTM3U`, `EXT-X-VERSION`, `EXT-X-TARGETDURATION`, `EXT-X-MEDIA-SEQUENCE`, `EXT-X-PLAYLIST-TYPE`, `EXT-X-INDEPENDENT-SEGMENTS`, `EXT-X-MAP`, `EXTINF`, `EXT-X-DISCONTINUITY`, `EXT-X-GAP`, `EXT-X-ENDLIST`) and with donor-relative URIs (`init.mp4`, `s1.m4s`, and so on).
4. WHEN the recipe timescale differs from the donor track timescale, THE Grafter SHALL quantize `tfdt` values to the donor track timescale and SHALL record the Quantization_Error per segment.
5. WHEN the Grafter writes timing for multiple tracks, THE Grafter SHALL subtract one Common_Origin from all tracks and SHALL add the recipe `baseShift` to all tracks.
6. IF the recipe segment count exceeds the DonorTemplate segment count, THEN THE Grafter SHALL return a typed error that states both counts.
7. WHEN the same recipe and DonorTemplate are supplied twice, THE Grafter SHALL return byte-identical output.

### Requirement 8: F1 TFDT Clock Jump and Missing EXT-X-DISCONTINUITY

**User Story:** As a player maintainer, I want a reproducer for a forward `tfdt` jump with no discontinuity tag, so that I can see how the player handles the timeline hole.

#### Acceptance Criteria

1. WHEN the F1 preset is selected, THE Grafter SHALL build 2.0 s segments from `donor-video-2s` with `tfdt` start times 0, 3.25, 5.25, and 7.25 seconds.
2. WHEN F1 output is analyzed, THE Core SHALL report a structural timeline hole of `[2.00, 3.25)` with a duration of 1.25 s, tagged with the `structural` Evidence_Layer.
3. THE F1 broken playlist SHALL contain no `#EXT-X-DISCONTINUITY` tag.
4. WHEN the F1 Candidate_Patch is applied, THE Patch_Engine SHALL insert one `#EXT-X-DISCONTINUITY` tag immediately before the segment 2 entry and SHALL change no other field.
5. WHEN F1 is played in the Workbench, THE Telemetry_Collector SHALL record `buffered` ranges and `requestVideoFrameCallback` `mediaTime` values, tagged with the `player` and `observable` Evidence_Layers.
6. WHILE no player or observable evidence of the hole has been recorded for a runtime, THE Workbench SHALL label F1 for that runtime as `structurally present, not observed`.

### Requirement 9: F2 Phantom EXT-X-GAP

**User Story:** As a player maintainer, I want a reproducer where a playlist marks an existing segment as a gap, so that I can see the player skip a segment that exists.

#### Acceptance Criteria

1. WHEN the F2 preset is selected, THE Grafter SHALL emit `#EXT-X-GAP` before the targeted segment entry while the segment file remains present in the Ghost_Stream_Output.
2. WHEN F2 is played, THE Telemetry_Collector SHALL record whether `hls.js` emitted `fragGap` for the targeted segment and whether the Virtual_Loader received a request for that segment URI.
3. WHEN the F2 Candidate_Patch is applied, THE Patch_Engine SHALL remove the single `#EXT-X-GAP` tag from the targeted segment and SHALL change no other field.
4. WHEN the F2 counter-example preset is selected, THE Grafter SHALL omit the targeted segment file from the Ghost_Stream_Output and SHALL emit no `#EXT-X-GAP` tag for the segment.
5. WHEN the F2 counter-example is played, THE Virtual_Loader SHALL return a local missing-URI diagnostic that names the segment URI, and THE Telemetry_Collector SHALL record the resulting `hls.js` error event.
6. THE Workbench SHALL present phantom-gap evidence (no loader request, `fragGap` event) and missing-segment evidence (loader request with diagnostic, error event) side by side.

### Requirement 10: F3 A/V Track Offset and Progressive Drift

**User Story:** As a player maintainer, I want a reproducer with a fixed or progressive audio-to-video offset, so that I can debug A/V sync handling on a public stream.

#### Acceptance Criteria

1. WHEN the F3 preset is selected, THE Grafter SHALL use `donor-av-beat` and SHALL shift the audio track `tfdt` values by `offset + drift × k` seconds for segment index k (starting at 0), where `offset` and `drift` are signed rationals from the recipe and MAY be negative.
2. WHEN F3 is built, THE Grafter SHALL leave the video track `tfdt` values unchanged relative to the Common_Origin, apart from the one recipe `baseShift` that the Grafter adds to every track.
3. WHEN F3 output is analyzed, THE Core SHALL report the AV_Delta for every segment as a signed rational, tagged with the `structural` Evidence_Layer.
4. WHEN F3 is played, THE Telemetry_Collector SHALL record the video flash `mediaTime` and the audio click onset time, tagged with the `observable` Evidence_Layer.
5. WHEN the F3 Candidate_Patch is applied, THE Patch_Engine SHALL set the audio track offset to align AV_Delta to zero for the targeted segments and SHALL leave video tracks, `mdat` payloads, and the recipe `baseShift` unchanged.
6. IF the donor in the recipe is not `donor-av-beat` for an F3 recipe, THEN THE Grafter SHALL return a typed error naming the donor ID.
7. WHEN a signed negative F3 offset or drift would otherwise produce a negative `tfdt` in any track, THE Grafter SHALL add the recipe `baseShift` jointly to the `tfdt` of ALL tracks so that every output `tfdt` is at least 0, and SHALL NOT normalize the audio track and the video track independently.
8. WHEN `baseShift` is applied, THE Grafter SHALL preserve the exact signed AV_Delta, equal to `offset + drift × k` for segment index k, for every segment.
9. IF the recipe `baseShift` is smaller than the minimum that Timeline_Arithmetic computes for the recipe, or is not an integer multiple of 1/gcd(all track timescales) seconds, THEN THE Grafter SHALL return a typed error that names the required minimum.
10. THE Media_Provenance_Report SHALL record the `baseShift` value used for the Ghost_Stream_Output (see Requirement 14 criterion 8).
11. WHEN a negative offset or drift is present, THE Grafter SHALL apply `baseShift` as the one common adjustment that Requirement 4 criteria 5, 7, and 8 define, so that the non-negative tick range of Requirement 4 criterion 7 and the signed AV_Delta of this requirement both hold.

### Requirement 11: F4 EXTINF vs Media Duration Divergence

**User Story:** As a player maintainer, I want a reproducer where playlist durations disagree with media durations, so that I can compare cold-seek and warm-seek segment selection.

#### Acceptance Criteria

1. WHEN the F4 preset is selected, THE Grafter SHALL set each segment `EXTINF` and each segment media duration (the sum of `trun` sample durations) independently from recipe values.
2. WHEN F4 output is analyzed, THE Core SHALL report pre-parse playlist bounds (cumulative `EXTINF`) and post-parse media bounds (cumulative media duration) per segment, tagged with the `structural` Evidence_Layer.
3. WHEN F4 is measured, THE Workbench SHALL run a cold-seek trial on a fresh player, with the seek target inside a segment region that the player has not parsed.
4. WHEN F4 is measured, THE Workbench SHALL run a warm-seek trial on a player that has parsed all segments, using the same seek target as the cold trial.
5. WHEN a seek trial completes, THE Telemetry_Collector SHALL record the segment sequence number that `hls.js` selected and the first presented frame `mediaTime`.
6. WHEN both trials complete, THE Workbench SHALL show the cold-seek and warm-seek segment selection and first frame side by side, and SHALL mark them as divergent only when the recorded values differ.
7. THE Workbench SHALL derive each seek target from the recipe and the experiment protocol, and SHALL record each seek as a stimulus event.

### Requirement 12: F5 Absorbed Large Jump and Version Boundary

**User Story:** As a player maintainer, I want a negative control and a version-boundary experiment, so that I can tell absorbed jumps from real faults and see behavior differences between `hls.js` versions.

#### Acceptance Criteria

1. WHEN the F5 absorbed-jump preset is selected, THE Grafter SHALL build a stream from `donor-video-2s` with a `+30.0 s` forward `tfdt` jump and no discontinuity tag.
2. WHEN the F5 boundary preset is selected, THE Grafter SHALL build a stream from `donor-video-2s` with a `+2.00 s` forward `tfdt` jump, equal to the segment duration.
3. WHEN F5 is played under both Pinned_Runtimes, THE Workbench SHALL run each runtime in its own player instance on the same Ghost_Stream_Output and SHALL record `buffered`, `timestampOffset`, `hls.js` events, and `mediaTime` samples per runtime.
4. WHEN F5 results are shown, THE Workbench SHALL present the outcome for `hls.js` 1.6.13 and 1.7.4 side by side and SHALL pair F5 with F1 as its negative control.
5. THE Workbench SHALL state any claim about version-specific threshold behavior (`>` in 1.6.13, `>=` in 1.7.4) as a hypothesis until recorded evidence for the runtime supports it.
6. WHEN F5 evidence for a runtime shows no buffered hole at the jump, THE Workbench SHALL label the jump `absorbed` for that runtime.

### Requirement 13: Single-Variable Candidate Patches

**User Story:** As a player maintainer, I want each candidate fix to change exactly one thing, so that any change in behavior can be attributed to that one change.

#### Acceptance Criteria

1. THE Patch_Engine SHALL provide one Candidate_Patch per applicable Fault_Experiment: F1 discontinuity insertion, F2 gap-tag removal, F3 track alignment, F4 `EXTINF` correction, and F5 discontinuity insertion.
2. WHEN a Candidate_Patch is applied, THE Patch_Engine SHALL return a structured diff that lists the one changed field and its before and after values.
3. WHEN a Candidate_Patch is applied, THE Patch_Engine SHALL leave all non-target tracks, all non-target segments, and all `mdat` payload bytes byte-identical.
4. WHEN a Candidate_Patch is applied to an already patched output, THE Patch_Engine SHALL return output equal to the input (idempotence).
5. IF a Candidate_Patch targets a segment index, track, or tag that does not exist, THEN THE Patch_Engine SHALL return a typed error that names the target.
6. WHEN the patched output is produced, THE Provenance_Verifier SHALL verify the patched output with the same checks as the broken output.

### Requirement 14: Media Provenance Report

**User Story:** As a recipient, I want a verifiable report that the pack carries only donor media, so that I can trust that no customer payload is present.

#### Acceptance Criteria

1. WHEN a Ghost_Stream_Output is verified, THE Provenance_Verifier SHALL compute the SHA-256 of every output `mdat` payload and SHALL compare each value with the matching donor segment `mdatSha256` in the manifest.
2. WHEN a Ghost_Stream_Output is verified, THE Provenance_Verifier SHALL regenerate the playlists and init segments from the recipe and DonorTemplate by the allowlist path and SHALL compare them with the supplied files byte-for-byte.
3. WHEN a Ghost_Stream_Output is verified, THE Provenance_Verifier SHALL scan every file for boxes outside the allowlist, including `udta` and `meta`, and SHALL scan the generated logs for filenames and URLs.
4. THE Media_Provenance_Report SHALL list the Public_Timing_Disclosure, and SHALL list each check with a pass or fail result and the file name.
5. IF any check fails, THEN THE Provenance_Verifier SHALL return an overall `fail` result that lists every failing file and check.
6. THE Media_Provenance_Report SHALL use the term "Media Provenance Report" and SHALL state that timing values are disclosed publicly and that the report is not a cryptographic proof against timing side channels.
7. WHEN the same inputs are verified twice, THE Provenance_Verifier SHALL produce byte-identical report JSON.
8. THE Media_Provenance_Report SHALL record the `baseShift` value in rational seconds, together with the `baseShift` tick count of each track, and SHALL list it in the Public_Timing_Disclosure.
9. WHEN a Launcher is present in the verified pack, THE Provenance_Verifier SHALL decode each base64 donor segment embedded in `launcher.html` and SHALL compare it byte-for-byte with the matching segment entry and the donor manifest.

### Requirement 15: Deterministic URL Hash Codec

**User Story:** As a sender, I want a shareable link, so that a recipient can open the reproducer without a file transfer.

#### Acceptance Criteria

1. WHEN the recipe equals a built-in preset, THE Hash_Codec SHALL encode the recipe as a compact short code that names the preset and the preset version.
2. WHEN the recipe is not a built-in preset, THE Hash_Codec SHALL encode the normalized recipe as a self-contained, versioned, URL-safe string.
3. IF the encoded self-contained hash exceeds the length budget of 2048 characters, THEN THE Hash_Codec SHALL return an `exceeds-budget` result that directs the user to the Repro_Pack.
4. WHEN a hash is decoded, THE Hash_Codec SHALL return the normalized recipe.
5. FOR ALL valid recipes, decoding the encoding SHALL produce the normalized recipe (round-trip property).
6. IF a hash is malformed, truncated, or carries an unknown version, THEN THE Hash_Codec SHALL return a typed error and SHALL NOT start playback.
7. WHEN the same recipe is encoded twice, THE Hash_Codec SHALL produce byte-identical hash strings.

### Requirement 16: Offline Self-Contained Repro Pack

**User Story:** As a sender, I want a single ZIP that works offline, so that the recipient needs no server and no network.

#### Acceptance Criteria

1. THE Pack_Builder SHALL build a ZIP with `fflate` from the recipe, the Ghost_Stream_Output pair, and the optional parameter `runtimeBundle?: Record<string, Uint8Array>`, and the ZIP SHALL contain the broken playlist, the patched playlist, all Ghost_Stream_Output segments for both, the Media_Provenance_Report, the canonical recipe JSON, a Sender_Expectation section, `pack-manifest.json`, `launcher.html`, and one `runtime/<key>` entry for each `runtimeBundle` entry.
2. THE Pack_Builder SHALL write entries in sorted path order, with a fixed modification time that is independent of the host time zone and a fixed compression level, and SHALL order the `runtime/` entries by key independent of the key insertion order of the `runtimeBundle` object.
3. WHEN the same recipe and the same `runtimeBundle` content (equal keys and equal bytes) are packaged twice, including on hosts with different `TZ` settings, THE Pack_Builder SHALL produce byte-identical ZIP files.
4. WHEN a ZIP is read, THE Core SHALL extract the recipe and the `runtime/` entries, and SHALL rebuild the ZIP from the extracted recipe with the extracted `runtime/` entries as the `runtimeBundle`, and the rebuilt ZIP SHALL equal the original byte-for-byte (rebuild idempotence).
5. WHEN `launcher.html` is opened from a `file://` URL, THE Launcher SHALL hydrate the recipe, the playlists, and the base64-encoded donor segments directly into the in-memory Virtual_FS from classic non-module inline `<script>` blocks (no `type="module"`, no ES module `import`), SHALL load the player runtime through classic `<script src>` tags that use relative paths into `runtime/`, and SHALL play the pack with no web server, no `fetch()` or `XMLHttpRequest` over `file://`, and no outbound network request.
6. IF the ZIP contains an entry outside the allowlist (the fixed pack paths and entries under `runtime/`), or an entry whose `mdat` hash does not match the manifest, or a `launcher.html` whose embedded donor segment bytes differ from the matching segment entry, THEN THE Core SHALL reject the pack with a typed error naming the entry.
7. THE Pack_Builder SHALL keep the Sender_Expectation section separate from the recipe so that the Grafter never reads the section.
8. WHERE the `runtimeBundle` parameter is omitted, THE Pack_Builder SHALL write no `runtime/` entry, SHALL write `"runtime": {"bundled": false, "files": []}` in `pack-manifest.json`, and SHALL write a Launcher that shows a local diagnostic "player runtime not bundled" and issues no network request.
9. WHERE the `runtimeBundle` parameter is provided, THE Pack_Builder SHALL write `"runtime": {"bundled": true, "files": [...]}` in `pack-manifest.json`, with each file listed by sorted path, byte size, and SHA-256.
10. THE Core SHALL import no module from `@ghost-stream/web` and SHALL treat `runtimeBundle` bytes as opaque, verified by an automated import-graph test.
11. WHEN the Workbench exports a ZIP, THE Workbench SHALL pass the real Pinned_Runtimes files (`hls.js` 1.6.13 and 1.7.4, as classic-script builds) as the `runtimeBundle`.
12. IF the Pinned_Runtimes files are unavailable at ZIP export time, THEN THE Workbench SHALL refuse the export with a typed `runtime-not-bundled` error and SHALL NOT export a ZIP without runtime files.
13. THE Pack_Builder SHALL write `launcher.html` such that an automated static check of its bytes finds no script element with `type="module"`, no ES `import` statement or `import()` expression, no `fetch(` call, no `XMLHttpRequest` reference, and no `<script src>` value that starts with `http:`, `https:`, or `file:`.
14. WHEN an automated Chromium test opens `launcher.html` from a `file://` URL, THE Launcher SHALL start playback, the test SHALL record zero network requests, and the browser console SHALL show no CORS error.

### Requirement 17: GitHub Issue Markdown for hls.js

**User Story:** As a sender, I want a pre-filled `hls.js` bug report, so that a maintainer receives all reproduction detail in one place.

#### Acceptance Criteria

1. WHEN the user requests an issue, THE Issue_Generator SHALL render Markdown that follows the `hls.js` bug report template sections.
2. THE Issue_Generator SHALL include the exact `hls.js` version, the player configuration, the recipe link (short code or hash), the observed frame and buffer trace, and the Candidate_Patch diff.
3. WHEN evidence is listed, THE Issue_Generator SHALL label each item with its Evidence_Layer.
4. IF no player or observable evidence exists for a Fault_Experiment, THEN THE Issue_Generator SHALL state that the fault is structurally present and not observed, and SHALL NOT use the word "reproduced".
5. THE Issue_Generator SHALL include no customer filename, CDN URL, or media byte.
6. WHEN the same inputs are supplied twice, THE Issue_Generator SHALL produce byte-identical Markdown.

### Requirement 18: Sender Mode Workbench

**User Story:** As a sender, I want to see the fault play within seconds of opening the workbench and to export a safe reproducer only after I confirm what is disclosed, so that I can judge the tool quickly and still keep control of what leaves my machine.

#### Acceptance Criteria

1. THE Workbench SHALL show a crimson quarantine chamber on the left, an interactive timeline graft conduit in the center, and a cyan donor chamber on the right.
2. WHEN the user chooses the built-in sample, THE Workbench SHALL load `sample-confidential-board` (labeled "CONFIDENTIAL Q4 BOARD") into the quarantine chamber from bundled static assets.
3. WHEN the user drops a local folder, THE Workbench SHALL load the files into the Virtual_FS and SHALL not upload the files anywhere.
4. THE timeline graft conduit SHALL display three lanes per segment: playlist expected (`EXTINF` cumulative), container sampled (`tfdt` and sample durations), and player presented (`mediaTime`).
5. WHEN the user selects a Fault_Experiment, THE Workbench SHALL display the structural findings, the Candidate_Patch diff, and the Public_Timing_Disclosure, and SHALL not require confirmation of the Public_Timing_Disclosure to view them or to play the stream.
6. WHEN the user confirms the Public_Timing_Disclosure, THE Workbench SHALL enable the export actions: URL hash copy, Repro_Pack ZIP download, and GitHub Issue Markdown.
7. WHEN an F1 to F5 preset is selected, THE Workbench SHALL list which Evidence_Layers have recorded data and which have none.
8. WHEN the sender-mode Workbench finishes its initial load, THE Workbench SHALL load `sample-confidential-board` and the F1 Ghost_Stream_Output (built from the built-in F1 preset and `donor-video-2s`) into the Virtual_FS from bundled static assets, and SHALL show an enabled "Play comparison" control in the initial view with no prerequisite interaction.
9. WHEN the user activates the "Play comparison" control once, THE Workbench SHALL start the Instant_Comparison, playing the CONFIDENTIAL Q4 BOARD stream on the left and the Ghost Donor stream on the right, without requiring confirmation of the Public_Timing_Disclosure.
10. WHILE the Public_Timing_Disclosure is unconfirmed, THE Workbench SHALL keep the three export actions disabled and SHALL keep playback, the timeline graft conduit, and the evidence view enabled.
11. WHILE the Instant_Comparison is playing, THE Workbench SHALL run the two streams in separate `hls.js` instances with separate media elements and Virtual_Loader instances (Requirement 20 criteria 3 and 4), SHALL keep the cross-origin request counter at zero (Requirement 19), and SHALL tag every telemetry record with its Evidence_Layer (Requirement 21).
12. WHILE the Instant_Comparison is playing, THE Workbench SHALL label F1 as "reproduced" only when a recorded `player` or `observable` record matches the F1 signature, and otherwise SHALL label it `structurally present, not observed` (Requirements 8 criterion 6 and 21 criterion 4).

### Requirement 19: Virtual File System and Zero Outbound Network

**User Story:** As a privacy officer, I want playback to stay inside the browser, so that no customer URL or media leaves the machine.

#### Acceptance Criteria

1. THE Virtual_Loader SHALL resolve every playlist, init segment, and media segment request from the Virtual_FS.
2. IF a requested URI is absent from the Virtual_FS, THEN THE Virtual_Loader SHALL fail the request locally with a diagnostic that names the missing URI, and SHALL NOT issue any `fetch` or `XMLHttpRequest`.
3. THE Virtual_Loader SHALL resolve absolute `http` and `https` URIs from the Virtual_FS by path only, and SHALL fail with the missing-URI diagnostic when no entry exists.
4. WHILE the Workbench is running, THE Workbench SHALL display a counter of observed cross-origin requests, taken from the browser resource timing entries.
5. WHEN a Workbench session loads, plays, and exports any preset, THE counter SHALL read zero.
6. THE Workbench SHALL build as a static bundle in `packages/web/dist` that needs no backend server and no API key.

### Requirement 20: Pinned hls.js Runtimes and Independent Players

**User Story:** As a player maintainer, I want exact `hls.js` versions and truly independent players, so that behavior differences are real.

#### Acceptance Criteria

1. THE Workbench SHALL bundle `hls.js` 1.6.13 and `hls.js` 1.7.4 and SHALL provide a runtime switcher between them.
2. WHEN a player is created, THE Workbench SHALL verify that `Hls.version` equals the selected pinned version, and SHALL show an error if the value differs.
3. WHEN two players run in the same view, THE Workbench SHALL give each player its own `hls.js` instance, its own media element, and its own Virtual_Loader instance.
4. THE Workbench SHALL not call `seek()` or set `currentTime` on one player in response to the state of another player during measurement.
5. WHEN the user switches runtime, THE Workbench SHALL destroy the previous `hls.js` instance and clear its Telemetry_Collector buffers before the next measurement begins.
6. THE Workbench SHALL record the runtime version with every telemetry sample.

### Requirement 21: Telemetry and Evidence Layers

**User Story:** As a maintainer, I want every observation tagged by layer and never faked, so that I can trust the claims.

#### Acceptance Criteria

1. THE Telemetry_Collector SHALL record `requestVideoFrameCallback` `mediaTime` and `presentationTime` for each presented frame.
2. THE Telemetry_Collector SHALL record `waiting` events, `buffered` ranges, `timestampOffset` values, and `hls.js` events with timestamps.
3. WHEN a record is stored, THE Telemetry_Collector SHALL tag the record with exactly one Evidence_Layer.
4. WHEN the Workbench or the Issue_Generator displays a fault as "reproduced", THE Workbench SHALL have at least one `player` or `observable` record from a real playback session that matches the fault signature.
5. THE Workbench SHALL pass original-stream observations only to the Comparator, and no observation SHALL be written into the recipe, the Grafter input, or the Ghost_Stream_Output.
6. IF `requestVideoFrameCallback` is unavailable in the browser, THEN THE Workbench SHALL mark the `observable` layer as `unavailable` and SHALL still record the `player` layer.

### Requirement 22: Recipient Blind Replay

**User Story:** As a recipient, I want to measure behavior before seeing the sender's claims, so that my observation is independent.

#### Acceptance Criteria

1. WHEN the Workbench opens from a URL hash or a ZIP, THE Workbench SHALL enter a Blind_Replay_Session that loads the recipe and the Ghost_Stream_Output but not the Sender_Expectation.
2. WHILE a Blind_Replay_Session is running, THE Workbench SHALL NOT render Sender_Expectation values in the page DOM.
3. WHEN the user starts the replay, THE Workbench SHALL run independent `hls.js` playback and SHALL record `mediaTime`, `buffered` holes, and `hls.js` events.
4. WHEN the replay of the broken and the patched stream completes, THE Workbench SHALL load the Sender_Expectation and SHALL reveal it.
5. WHEN the Sender_Expectation is revealed, THE Comparator SHALL highlight the first divergence between expected and observed values, with its Evidence_Layer, runtime version, and time.
6. IF no divergence exists, THEN THE Comparator SHALL state that the observations match the expectation for the measured layers.
7. WHEN the broken stream and the patched stream are both played, THE Workbench SHALL show the single-variable Candidate_Patch diff next to the measured difference.

### Requirement 23: Recipient MCP Server

**User Story:** As a maintainer using Kiro IDE, I want to audit a received ghost pack through MCP, so that no raw customer file reaches the model context.

#### Acceptance Criteria

1. THE MCP_Server SHALL run over stdio and SHALL expose exactly three tools: `inspect_public_recipe`, `graft_from_recipe`, and `verify_sanitization`.
2. WHEN `inspect_public_recipe` receives a Repro_Pack path, a recipe JSON, or a URL hash, THE MCP_Server SHALL return the normalized recipe, the Fault_Experiment ID, and the Public_Timing_Disclosure.
3. WHEN `graft_from_recipe` receives a recipe and a donor ID, THE MCP_Server SHALL call the Grafter and SHALL return the output file list with sizes and SHA-256 values.
4. WHEN `verify_sanitization` receives a Repro_Pack path, THE MCP_Server SHALL return the Media_Provenance_Report.
5. IF a tool receives a path that is not a `.zip` or `.json` file, or a ZIP that fails Requirement 16 criterion 6, THEN THE MCP_Server SHALL return a typed error and SHALL NOT echo any file content or file name from outside the allowlist.
6. THE MCP_Server SHALL return only recipe fields, report fields, hashes, and counts, and SHALL cap each response at 64 KiB.
7. THE MCP_Server SHALL import only `@ghost-stream/core` and `@modelcontextprotocol/sdk` for its logic.

### Requirement 24: Required Property P1, Rational Boundary Preservation and Bounded Rounding

**User Story:** As a developer, I want a required property test for timeline arithmetic, so that cross-timescale errors cannot accumulate silently.

#### Acceptance Criteria

1. THE PBT_Suite SHALL include a required `fast-check` property named "P1" in `packages/core/tests/pbt`, running at least 100 cases per execution.
2. FOR ALL generated segment duration lists and timescale pairs (including 1000, 48000, 90000, and 44100), converting each boundary between timescales SHALL preserve the boundary exactly when the exact rational boundary is an integer in the target timescale.
3. FOR ALL generated boundary sequences of length up to 1000, the absolute Quantization_Error at every index SHALL be at most 0.5 tick of the target timescale, independent of the index (non-accumulating rounding error).
4. FOR ALL generated 64-bit `tfdt` values from 0 to 2^64 - 1, writing then parsing a version 1 `tfdt` SHALL return the identical `BigInt`.
5. FOR ALL generated rational pairs, converting from timescale A to B and back to A SHALL return a value within `(A + B) / (2B)` ticks of timescale A (within 1 tick of the coarser timescale `min(A, B)`, and within 1 tick of A whenever `B >= A`).
6. IF P1 fails, THEN THE PBT_Suite SHALL report the `fast-check` seed and the shrunk counterexample.

### Requirement 25: Required Property P2, Media Provenance and Privacy Invariance

**User Story:** As a security reviewer, I want a required property test for privacy, so that customer-specific content provably cannot influence the output.

#### Acceptance Criteria

1. THE PBT_Suite SHALL include a required `fast-check` property named "P2", running at least 100 cases per execution.
2. FOR ALL generated customer fixtures with an identical timing structure, replacing the `mdat` bytes, filenames, CDN domains, and `udta` and `meta` box contents with arbitrary values SHALL yield an identical canonical recipe.
3. FOR ALL such fixtures, grafting the extracted recipe onto a DonorTemplate SHALL yield output whose per-segment `mdat` SHA-256 values equal the manifest values.
4. FOR ALL such fixtures, the Ghost_Stream_Output SHALL contain none of the injected filenames, CDN domains, or private box contents as byte substrings.
5. FOR ALL such fixtures, the Provenance_Verifier SHALL return an overall `pass`.
6. IF P2 fails, THEN THE PBT_Suite SHALL report the `fast-check` seed and the shrunk counterexample.

### Requirement 26: Required Property P3, Recipe Normalization, Hash Round Trip, and ZIP Idempotence

**User Story:** As a developer, I want a required property test for recipe serialization, so that every delivery form carries the same recipe.

#### Acceptance Criteria

1. THE PBT_Suite SHALL include a required `fast-check` property named "P3", running at least 100 cases per execution.
2. FOR ALL generated recipes, normalizing twice SHALL equal normalizing once (idempotence).
3. FOR ALL pairs of logically equivalent recipes (different key order, equal rationals in different forms), normalization SHALL produce byte-identical canonical JSON.
4. FOR ALL generated valid recipes, decoding the Hash_Codec encoding SHALL equal the normalized recipe.
5. FOR ALL generated valid recipes, building the Repro_Pack twice with the same deterministic stub `runtimeBundle` SHALL produce byte-identical ZIP files.
6. FOR ALL generated valid recipes, extracting the recipe and the `runtime/` entries from a built ZIP and rebuilding with the extracted entries as the `runtimeBundle` SHALL produce a ZIP byte-identical to the original.
7. THE PBT_Suite SHALL run P3 inside `@ghost-stream/core` with a deterministic stub `runtimeBundle` (small fixed byte arrays) and SHALL import no module from `@ghost-stream/web`, so that P3 completes its 100 or more cases without the real `hls.js` bundles.
8. FOR ALL generated valid recipes, building the Repro_Pack with the `runtimeBundle` omitted twice SHALL produce byte-identical ZIP files that contain no `runtime/` entry and whose `pack-manifest.json` records `"bundled": false`.
9. FOR ALL generated valid recipes and all permutations of the `runtimeBundle` key insertion order, building the Repro_Pack SHALL produce byte-identical ZIP files.
10. IF P3 fails, THEN THE PBT_Suite SHALL report the `fast-check` seed and the shrunk counterexample.

### Requirement 27: Required Property P4, ISO-BMFF Parser Robustness

**User Story:** As a developer, I want a required property test for the parser, so that valid input is read correctly and hostile input fails safely.

#### Acceptance Criteria

1. THE PBT_Suite SHALL include a required `fast-check` property named "P4", running at least 100 cases per execution.
2. FOR ALL generated valid segments (1 to 4 tracks, 1 to 3 `traf` boxes per `moof`, 1 to 3 `trun` boxes per `traf`, `tfdt` versions 0 and 1), parsing then serializing then parsing SHALL produce an equal structure.
3. FOR ALL such segments, the parsed per-track sample counts and duration sums SHALL equal the generator inputs.
4. FOR ALL generated byte buffers formed by truncating a valid segment at any offset, or by mutating box sizes and types, THE ISOBMFF_Parser SHALL either return a structure or return a typed `ParseError` whose offset is at most the input length.
5. FOR ALL such buffers, THE ISOBMFF_Parser SHALL terminate after at most a number of box reads proportional to the input length, and SHALL throw no untyped exception.
6. IF P4 fails, THEN THE PBT_Suite SHALL report the `fast-check` seed and the shrunk counterexample.

### Requirement 28: Required Property P5, Candidate Patch Idempotence and Isolation

**User Story:** As a developer, I want a required property test for patches, so that every patch changes exactly one variable.

#### Acceptance Criteria

1. THE PBT_Suite SHALL include a required `fast-check` property named "P5", running at least 100 cases per execution.
2. FOR ALL generated Ghost_Stream_Outputs and each applicable Candidate_Patch, applying the patch twice SHALL equal applying the patch once.
3. FOR ALL such cases, the byte-level and field-level diff between the input and the patched output SHALL be limited to the targeted field.
4. FOR ALL such cases, non-target tracks, non-target segments, and all `mdat` payload bytes SHALL be byte-identical between the input and the patched output.
5. FOR ALL such cases, the structured diff returned by the Patch_Engine SHALL list exactly one changed field.
6. IF P5 fails, THEN THE PBT_Suite SHALL report the `fast-check` seed and the shrunk counterexample.

### Requirement 29: Required Property P6, A/V Offset and Drift Invariance

**User Story:** As a developer, I want a required property test for A/V arithmetic, so that no code path normalizes audio and video independently.

#### Acceptance Criteria

1. THE PBT_Suite SHALL include a required `fast-check` property named "P6", running at least 100 cases per execution.
2. FOR ALL generated A/V streams and shift values d, shifting the `tfdt` of all tracks by the same d SHALL leave every segment AV_Delta unchanged after Common_Origin subtraction.
3. FOR ALL generated A/V streams and shift values d, shifting the `tfdt` of only the audio track by d SHALL change every segment AV_Delta by exactly +d as an exact rational.
4. FOR ALL generated A/V streams and shift values d, shifting the `tfdt` of only the video track by d SHALL change every segment AV_Delta by exactly -d as an exact rational.
5. FOR ALL generated streams with progressive drift, the AV_Delta differences between consecutive segments SHALL equal the drift value.
6. FOR ALL generated A/V streams (including track timescale pairs 90000 and 48000) with a negative offset, a negative drift, or both, including values that make the unshifted audio `tfdt` negative, every output `tfdt` of every track SHALL be at least 0.
7. FOR ALL such streams, the `baseShift` SHALL be identical for all tracks, SHALL be the smallest integer multiple of 1/gcd(all track timescales) seconds that makes every output `tfdt` at least 0, and SHALL be 0 when no unshifted `tfdt` is negative.
8. FOR ALL such streams, every segment AV_Delta after `baseShift` SHALL equal exactly `offset + drift × k` for segment index k, that is, the AV_Delta that the same stream has without `baseShift`.
9. IF P6 fails, THEN THE PBT_Suite SHALL report the `fast-check` seed and the shrunk counterexample.

### Requirement 30: Test Execution, Build, and Submission Compliance

**User Story:** As a maintainer, I want one command per quality gate, so that regressions and compliance breaks are caught early.

#### Acceptance Criteria

1. WHEN `pnpm test:pbt` runs, THE PBT_Suite SHALL execute P1, P2, P3, P4, P5, and P6, and the command SHALL exit with a nonzero status if any property is missing or fails.
2. WHEN `pnpm test` runs, THE Ghost_Stream_System SHALL run the Core unit tests and the PBT_Suite.
3. WHEN `pnpm build` runs, THE Ghost_Stream_System SHALL build Core, Workbench, and MCP_Server with TypeScript `strict` enabled.
4. WHEN `pnpm verify:kiroween` runs, THE verifier SHALL pass only if the steering files (`.kiro/steering/product.md`, `.kiro/steering/architecture-invariants.md`, `.kiro/steering/tech.md`, and `.kiro/steering/ui-design.md`), `LICENSE`, `README.md`, and the donor manifest exist and `.kiro` is not gitignored.
5. WHEN `pnpm donors:build` runs twice with the same tool versions, THE donors build script SHALL produce identical bytes and an identical `manifest.json`.
6. THE Core SHALL run on Node 20 or later and SHALL have no runtime dependency on `ffmpeg.wasm`.
7. THE Ghost_Stream_System SHALL run offline with no paid cloud API key.

### Requirement 31: Frankenstein Surgical Stage, Progressive Disclosure, and Kiro Chimera Lab

**User Story:** As a judge or streaming engineer opening Ghost Stream for the first time, I want the opening viewport to visually convey the Frankenstein dissection-and-suture workflow at a glance without protocol clutter, while still offering one-click blind replay and full forensic/Kiro MCP inspection below the fold.

#### Acceptance Criteria

1. THE Workbench SHALL style its surfaces according to `.kiro/steering/ui-design.md`, using deep surgical obsidian (`#08090c`), spectral bio-teal (`#2dd4bf`), arterial crimson (`#f43f5e`), and suture emerald (`#34d399`), two system font stacks (zero external font network requests), sentence-case `<h1>`/`<h2>` section headings without pre-heading uppercase `.eyebrow` kickers, and no text smaller than `13px` (`0.8125rem`) above the fold.
2. THE global `<header>` SHALL display the `Ghost Stream` wordmark with primary visual weight alongside mode status, `Open Repro Pack (.zip)`, and the `0 cross-origin requests` readout on a single compact desktop row, and SHALL relocate `RuntimeSwitcher` (`1.7.4` / `1.6.13`) out of `<header>` into the Fault Lab toolbar so that Requirement 20 criterion 1 remains satisfied without top-bar clutter.
3. THE left quarantine monitor (`ChamberLeft`) SHALL render the bundled same-origin `16:9` darkroom illustration `packages/web/src/assets/art/confidential-boardroom.webp` (`data-testid="art-confidential-poster"`, `pointer-events: none`) inside `video-slot-left` while playback is idle/staging (cross-fading to `opacity: 0` during active playback so MSE `<video>` frames are unobstructed), paired with a non-interactive Corporate Confidential Broadcast HUD overlay (`INTERNAL LIVE · Q4 REVENUE BRIEFING`, `corp-live.internal` watermark) and an active crimson fracture alert when unpatched playback encounters a timeline hole.
4. THE right donor monitor (`ChamberRight`) SHALL render the bundled same-origin `16:9` darkroom illustration `packages/web/src/assets/art/ghost-vessel.webp` (`data-testid="art-ghost-poster"`, `pointer-events: none`) inside `video-slot-right` while playback is idle/staging (cross-fading to `opacity: 0` during active playback), paired with a non-interactive Spectral Ghost Body calibration reticle overlay (`SYNTHETIC GHOST BODY · 0 PRIVATE PIXELS`), visually distinguishing the safe public synthetic body from the quarantined corporate stream.
5. THE center conduit (`ConduitCenter`) SHALL render an inline **Frankenstein Surgical Suture Bridge SVG** matched to the monitor row height—showing private fields (`mdat`, `udta/meta`, `filenames`, `CDN URLs`) severed on a crimson blocked branch and public timing skeleton fields (`EXTINF`, `tfdt`, `sample durations`, `discontinuity / gap flags`) crossing on a bio-teal branch with a crimson fracture arc when unpatched and emerald cross-stitches (`╳─╳─╳`) when `patchApplied` is true—while keeping the per-segment three-lane breakdown (`GraftConduit` segment strips) inside a collapsible `<details>` drawer (`data-testid="conduit-inspector-drawer"`) collapsed by default so initial viewport height stays compact.
6. THE `LiveLanes` section immediately below the three-column stage SHALL render a full-width horizontal **4-Vertebrae X-Ray Timeline Spine** (`0.0s` to `axisEndS`) showing per-segment vertebrae (`Seg 1`–`Seg 4`), a live `mediaTime` playhead indicator from `Telemetry_Collector`, the `[2.00, 3.25)` crimson fracture gap when unpatched, and emerald surgical cross-stitches when patched, while keeping the detailed four-lane rows (`lane-expected`, `lane-sampled`, `lane-buffered`, `lane-presented`) accessible inside a collapsible `<details>` drawer (`data-testid="live-lanes-drawer"`).
7. WHEN `Public_Timing_Disclosure` is confirmed in `DisclosureGate`, THE Workbench SHALL enable an additional **"Enter Recipient Blind Replay"** control (`data-testid="enter-blind-replay"`) alongside URL hash copy, Repro_Pack ZIP download, and GitHub Issue Markdown; activating it SHALL encode the selected recipe via `encodeRecipe` and navigate `window.location.hash` directly into Recipient Blind Replay mode (while keeping it disabled whenever `Public_Timing_Disclosure` is unconfirmed, per Requirement 18 criteria 6 and 10).
8. THE below-the-fold `ExperimentPanel` SHALL surface the `DisclosureGateSlot` prominently above a three-tab ARIA `tablist` (`data-testid="studio-tabs"`):
   - Tab 1 (`tab-scenarios`, active by default): `Fault Scenarios (F1–F5)` with plain-language scenario subtitles, `RuntimeSwitcher` (`1.7.4` vs `1.6.13`), structural findings, candidate patch diff, and live `F2`/`F4`/`F5` experiment views.
   - Tab 2 (`tab-chimera-kiro`): `Frankenstein Chimera & Kiro MCP Lab`, rendering (a) the bundled same-origin `16:9` anatomical illustration `packages/web/src/assets/art/chimera-spine.webp` (`data-testid="art-chimera-spine"`) paired with an interactive **5-Organ Chimera Architecture** diagram (`ISO-BMFF Binary Surgeon`, `Rational Clock Math`, `In-Memory Virtual CDN & Dual MSE`, `Frame/Audio Hardware Telemetry`, `Kiro Recipient MCP Server`) whose active nodes highlight from real Workbench state, and (b) a live read-only **Kiro MCP Inspector** previewing the exact JSON outputs of `inspect_public_recipe`, `verify_sanitization`, and `graft_from_recipe` computed in-memory via `@ghost-stream/core` on the selected preset recipe and public donor (plus a concise summary of the P1–P6 `fast-check` property guardrails).
   - Tab 3 (`tab-provenance`): `Provenance & Evidence Ledger`, housing the `Public_Timing_Disclosure` list, `EvidenceLedger`, and `RuntimeStatus` rows (kept mounted in the DOM via `hidden` when inactive so telemetry state and DOM queries remain deterministic).

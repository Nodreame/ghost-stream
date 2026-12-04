# Design Document

## Overview

Ghost Stream turns a confidential HLS/fMP4 playback bug into a shareable, blind-replayable reproducer without ever letting raw customer media, filenames, or CDN URLs leave the sender's machine. The sender's only contribution to the output is a small, versioned, allowlisted `TimelineRecipe` — the structural timing facts of the bug (segment durations, per-track `tfdt` boundaries, playlist flags, F1-F5 parameters). That recipe is grafted onto a public, synthetic, blue-slate donor stream from `packages/donors/assets/manifest.json` to produce a `Ghost_Stream_Output` that a recipient can audit, blind-replay, and patch.

The design has three runtime surfaces sharing one pure logic core:

- **`@ghost-stream/core`** — a zero-DOM, zero-filesystem TypeScript library. Everything that touches bytes, rational time, recipes, grafting, patches, provenance, the URL hash, and the ZIP pack lives here, so it runs identically in the browser (Workbench), in Node (MCP server, build scripts), and inside `vitest`/`fast-check` (PBT suite).
- **`@ghost-stream/web`** — the Obsidian Forensic Workbench (React 19 + Vite + Tailwind). It owns everything that needs a DOM, a media element, or `hls.js`: the Virtual_FS/Virtual_Loader, the two pinned `hls.js` instances, telemetry capture, and the sender/recipient UI modes.
- **`@ghost-stream/mcp-server`** — a thin stdio MCP server that imports only `@ghost-stream/core` and the MCP SDK, so a maintainer in Kiro IDE can audit a pack without the model ever touching a raw customer file.

`@ghost-stream/donors` stays a data-only package (deterministic `ffmpeg` build script plus generated assets and `manifest.json`). It has no runtime code and no dependents in `package.json` today; this design treats it as a filesystem-only asset source that each host (Workbench via its static bundle, MCP server and the PBT suite via `node:fs`) loads itself. `Core` never performs I/O — it only validates and consumes already-loaded bytes, which is what keeps `graftGhostStream` physically unable to see anything the caller did not hand it (Architecture Invariant 1).

## Architecture

### Package and data-flow view

```mermaid
graph TB
    subgraph Sender["Sender machine (data never leaves here)"]
        CustomerMedia["Customer fMP4/HLS<br/>(raw mdat, filenames, CDN URLs)"]
    end

    subgraph Core["@ghost-stream/core (zero-DOM, zero-fs, pure)"]
        ISOP["ISOBMFF_Parser / Serializer"]
        HLSP["HLS_Parser / Generator"]
        TA["Timeline_Arithmetic<br/>(Rational, BigInt, baseShift)"]
        RE["Recipe_Extractor"]
        GR["Grafter (graftGhostStream)"]
        PE["Patch_Engine"]
        PV["Provenance_Verifier"]
        HC["Hash_Codec"]
        PB["Pack_Builder (fflate)"]
        IG["Issue_Generator"]
        PRE["Fault_Experiment presets F1-F5"]
    end

    subgraph Donors["@ghost-stream/donors (data only)"]
        MAN["manifest.json<br/>donors + samples"]
        ASSETS["donor-video-2s, donor-av-beat<br/>sample-confidential-board"]
    end

    subgraph Web["@ghost-stream/web (Workbench, browser)"]
        VFS["Virtual_FS + Virtual_Loader"]
        PLAYERS["hls.js 1.6.13 / 1.7.4<br/>independent instances"]
        TEL["Telemetry_Collector"]
        CMP["Comparator"]
        UI["Sender mode / Recipient blind replay"]
    end

    subgraph MCP["@ghost-stream/mcp-server (stdio)"]
        TOOLS["inspect_public_recipe<br/>graft_from_recipe<br/>verify_sanitization"]
    end

    CustomerMedia -->|"box headers + timing boxes only"| RE
    RE -->|TimelineRecipe JSON, allowlisted| HC
    RE --> PB
    MAN -->|DonorTemplate bytes + hashes| GR
    ASSETS -->|DonorTemplate bytes + hashes| GR
    HC -->|decoded recipe| GR
    GR -->|Ghost_Stream_Output| PV
    GR --> PB
    PE --> PB
    PV --> PB
    PB -->|ZIP with optional runtimeBundle| Web
    PB --> MCP
    HC -->|URL hash| Web
    IG --> Web

    VFS --> PLAYERS
    PLAYERS --> TEL
    TEL --> CMP
    CMP -.->|"original-stream observations,<br/>Comparator only"| UI
    UI -.->|"never fed back"| GR

    Web <-->|"workspace:* dependency"| Core
    MCP <-->|"workspace:* dependency"| Core
```

The dotted edges mark the two one-way boundaries that Architecture Invariant 2 requires: original-stream playback observations flow only into the Comparator, and the Grafter never receives them back. The diagram also shows why `Core` cannot read `manifest.json` itself — `Donors` has no `exports`/`main` and is not a declared dependency of `Core`'s `package.json`; each host loads the manifest and asset bytes through its own I/O and hands `Core` a `DonorTemplate` value.

### Why Core stays host-agnostic

| Concern | Host that performs it | Why not in Core |
|---|---|---|
| Reading `packages/donors/assets/manifest.json` + segment files | Workbench (bundled static assets via Vite), MCP server (`node:fs` + a new `@ghost-stream/donors` workspace dependency to be added in `packages/mcp-server/package.json` during implementation), PBT suite (`node:fs` fixture loader in `tests/pbt`) | `Core` must run with zero DOM **and** be importable by a browser bundle; adding `node:fs` would break the browser build, and `fetch`-ing from a browser build would violate Architecture Invariant 4 |
| Reading the two pinned `hls.js` builds for `runtimeBundle` | Workbench, from its own `node_modules/hls.js` and `node_modules/hls-v16` (`hls.min.js` UMD classic-script builds, confirmed present at `packages/web/node_modules/hls.js/dist/hls.min.js` and the `hls-v16` alias) | Same reason; `Core`'s `Pack_Builder` only accepts `runtimeBundle?: Record<string, Uint8Array>` and treats the bytes as opaque (Requirement 16 criterion 10) |
| Rendering, player instances, Resource Timing counter | Workbench only | Zero-DOM constraint in `tech.md` |

### Sender mode sequence

```mermaid
sequenceDiagram
    actor Sender
    participant UI as Workbench (sender mode)
    participant RE as Recipe_Extractor
    participant GR as Grafter
    participant PV as Provenance_Verifier
    participant PB as Pack_Builder

    Sender->>UI: open sample / drop local folder (Virtual_FS only)
    UI->>RE: extract(customerStream, faultExperiment)
    RE-->>UI: TimelineRecipe + Public_Timing_Disclosure
    UI->>GR: graftGhostStream(recipe, donorTemplate)
    GR-->>UI: Ghost_Stream_Output (broken + patched)
    UI->>PV: verify(output, donorTemplate)
    PV-->>UI: Media_Provenance_Report
    Note over UI: Playback, timeline conduit, evidence view<br/>all enabled with no disclosure confirmation
    Sender->>UI: confirm Public_Timing_Disclosure
    UI->>PB: buildPack(recipe, output, report, runtimeBundle)
    PB-->>Sender: ZIP / URL hash / Issue Markdown (now enabled)
```

### Recipient blind replay sequence

```mermaid
sequenceDiagram
    actor Recipient
    participant UI as Workbench (recipient mode)
    participant VFS as Virtual_FS / Virtual_Loader
    participant TEL as Telemetry_Collector
    participant CMP as Comparator

    Recipient->>UI: open URL hash or ZIP
    UI->>UI: load recipe + Ghost_Stream_Output only<br/>(Sender_Expectation withheld)
    Recipient->>UI: start replay
    UI->>VFS: hls.js requests resolved from Virtual_FS
    VFS->>TEL: buffered/mediaTime/hls.js events, tagged by Evidence_Layer
    Recipient->>UI: reveal
    UI->>CMP: compare(Sender_Expectation, observed)
    CMP-->>Recipient: first divergence (or "matches") + Candidate_Patch diff
```

## Components and Interfaces

All interfaces below live in `@ghost-stream/core/src` unless noted. Names match the Glossary in `requirements.md` and the EARS component names (`ISOBMFF_Parser`, `Grafter`, and so on).

### 1. ISOBMFF_Parser / ISOBMFF_Serializer (`core/src/isobmff/`) — Requirements 1, 2

```typescript
export type ParseError = {
  kind: 'ParseError';
  offset: number;
  boxType: string | null;
  message: string;
};

export interface TrackInfo {
  trackId: number;
  mdhdTimescale: number;
  trexDefaults: { defaultSampleDuration: bigint; defaultSampleSize: number; defaultSampleFlags: number };
}

export interface SampleTiming {
  decodeTime: bigint;        // Decode_Timeline (tfdt + cumulative durations), per track timescale
  presentationTime: bigint;  // Decode_Timeline + composition offset
  duration: bigint;
  size: number;
  mdatByteRange: { start: number; end: number };
}

export interface TrunBox { sampleCount: number; samples: SampleTiming[]; }
export interface TfdtBox { version: 0 | 1; baseMediaDecodeTime: bigint; }
export interface TrafBox { trackId: number; tfdt: TfdtBox; truns: TrunBox[]; }
export interface MoofBox { trafs: TrafBox[]; }

export interface ParsedInit { tracks: TrackInfo[]; rawBoxes: RawBox[] /* unknown boxes, pass-through */ }
export interface ParsedSegment { moofs: MoofBox[]; mdatRanges: Array<{ start: number; end: number }>; rawBoxes: RawBox[] }

export function parseInitSegment(bytes: Uint8Array): ParsedInit | ParseError;
export function parseMediaSegment(bytes: Uint8Array): ParsedSegment | ParseError;
export function serializeInitSegment(parsed: ParsedInit): Uint8Array;
export function serializeMediaSegment(parsed: ParsedSegment, mdatPayloads: Uint8Array[]): Uint8Array;
```

- A box-nesting counter enforces the 16-level cap (Requirement 1.8); exceeding it, an oversized declared box length, or a missing required child (`tfdt` inside `traf`, `trun` inside `traf`) returns a `ParseError` carrying the offending byte offset and box type instead of throwing.
- `tfdt` version 0/1 both decode to `bigint` (Requirement 1.3/1.4); the serializer re-derives the version per Requirement 2.4 (`>2^32-1` forces v1, otherwise the original version is preserved) rather than trusting a caller-supplied flag.
- Unknown top-level and child boxes are kept as opaque `RawBox { type: string; bytes: Uint8Array }` entries and re-emitted byte-for-byte on serialize (Requirement 2.5), which is what makes the parse→serialize→parse round trip (Requirement 2.2, Property P4) hold even for boxes Ghost Stream does not model.
- The parser never reports a per-track zero-origin; `TrackInfo`/`TrafBox` carry raw tick values, and the one `Common_Origin` subtraction happens later in `Timeline_Arithmetic` (Requirement 1.9) — this is what Property P6 depends on to catch any code path that normalizes audio and video independently.

### 2. HLS_Parser / HLS_Generator (`core/src/hls/`) — Requirement 3

```typescript
export interface PlaylistSegment {
  extinf: Rational;           // exact rational seconds
  uri: string;                // donor-relative after grafting; passthrough otherwise
  discontinuity: boolean;
  gap: boolean;
}

export interface ParsedPlaylist {
  version: number;
  targetDuration: number;
  mediaSequence: number;
  playlistType: 'VOD' | 'EVENT' | null;
  mapUri: string | null;
  endList: boolean;
  segments: PlaylistSegment[];
  unmodeledTags: Array<{ afterSegmentIndex: number; raw: string }>; // Requirement 3.6
}

export type HlsParseError = { kind: 'HlsParseError'; line: number; message: string };

export function parsePlaylist(text: string): ParsedPlaylist | HlsParseError;
export function generatePlaylist(playlist: ParsedPlaylist): string; // canonical form, '\n', trailing newline
```

`generatePlaylist` only ever writes the allowlisted tag set from Requirement 7.3; `unmodeledTags` round-trip through parse→generate unchanged, which is what the design relies on for Requirement 3.4/3.6 (not one of P1-P6, covered by a dedicated unit+property test per the Testing Strategy).

### 3. Timeline_Arithmetic (`core/src/timeline/`) — Requirement 4; backbone of Properties P1 and P6

```typescript
export interface Rational { readonly num: bigint; readonly den: bigint; } // always reduced, den > 0

export function add(a: Rational, b: Rational): Rational;
export function subtract(a: Rational, b: Rational): Rational;
export function scale(a: Rational, k: bigint): Rational;
export function toTimescale(value: Rational, timescaleTicksPerSecond: bigint): { ticks: bigint; quantizationError: Rational };
export function fromTicks(ticks: bigint, timescale: bigint): Rational;

export type RangeError = { kind: 'RangeError'; trackId: number; ticks: bigint };

export interface BaseShiftInput {
  tracks: Array<{ trackId: number; timescale: bigint; unshiftedTicks: bigint[] }>; // per-segment tfdt ticks before baseShift
}
export interface BaseShiftResult { baseShiftSeconds: Rational; perTrackTicks: Map<number, bigint>; }

/** Requirement 4.5/4.8/4.9: one Common_Origin and one baseShift applied jointly to every track. */
export function computeCommonOriginAndBaseShift(input: BaseShiftInput): BaseShiftResult | RangeError;
```

- `toTimescale` always converts in rational form first and quantizes only at the output boundary (Requirement 4.3), rounding half-up and returning the exact `quantizationError` in target-timescale ticks (Requirement 4.4) — this is Property P1's core.
- `computeCommonOriginAndBaseShift` is the single function both the Grafter's generic path (Requirement 4.8) and the F3 preset path (Requirement 10.7/10.11) call. `baseShiftSeconds` is defined as the smallest non-negative integer multiple of `1/gcd(all track timescales)` seconds that makes every track's every output tick ≥ 0, and `0` when none would be negative (Requirement 4.9). Because it is an exact integer-tick quantity in every track's own timescale, adding it never changes any already-quantized value's rounding and therefore never changes `AV_Delta` (Requirement 4.10, Property P6) — this is the mechanism, not just an assertion: `perTrackTicks` is computed once from `gcd(timescales)` and added as whole ticks, so no `toTimescale` call re-quantizes a value that has already been rounded.
- If no amount of baseShift can keep a tick count within `[0, 2^64-1]`, or a value is out of range before baseShift, the function returns a typed `RangeError` instead of a negative or overflowing `BigInt` (Requirement 4.7).

### 4. TimelineRecipe schema and Recipe_Extractor (`core/src/recipe/`) — Requirement 5; backbone of Property P3 (shape/normalization) and precondition for P2 (privacy)

```typescript
export interface TimelineRecipe {
  schemaVersion: 1;
  recipeVersion: string;
  faultExperiment: 'F1' | 'F2' | 'F3' | 'F4' | 'F5';
  donorId: string;
  baseShift: Rational; // seconds; 0 when not required
  tracks: Array<{
    trackId: number;
    timescale: number;
    tickBoundaries: bigint[]; // per-segment tfdt, before baseShift
  }>;
  segments: Array<{
    extinf: Rational;
    sampleDurationTotal: bigint;
    discontinuity: boolean;
    gap: boolean;
  }>;
  f3?: { offset: Rational; drift: Rational }; // present only for faultExperiment === 'F3'
}

export type RecipeError = { kind: 'RecipeError'; field: string; message: string };

export function extractRecipe(customerStream: ParsedCustomerStream, faultExperiment: string): TimelineRecipe | RecipeError;
export function normalizeRecipe(recipe: unknown): TimelineRecipe | RecipeError; // rejects unknown fields/schemaVersion
export function canonicalRecipeJson(recipe: TimelineRecipe): string; // stable key order, rationals in lowest terms
export function publicTimingDisclosure(recipe: TimelineRecipe): PublicTimingDisclosure;
```

- `extractRecipe` only reads box headers and the timing boxes named in Requirement 5.2 (`mdhd`, `tfhd`, `tfdt`, `trun`, `trex`) plus playlist tags; it is never handed `mdat` payload bytes, so there is no code path by which they could reach `TimelineRecipe` — this is the structural precondition that Property P2 exercises by fuzzing everything *outside* this allowlist while holding timing fixed.
- `normalizeRecipe` is the single gate every delivery path (Hash_Codec decode, Pack_Builder read, MCP `inspect_public_recipe`) calls before trusting a recipe; it rejects unknown fields and unknown major `schemaVersion` by name (Requirement 5.5).
- `canonicalRecipeJson` fixes key order and reduces every `Rational` to lowest terms so logically-equal recipes serialize byte-identically (Requirement 5.4), which `encode()` in the Hash_Codec and `buildPack()` both rely on for determinism (Property P3).

### 5. DonorTemplate loading and validation (`core/src/donor/`) — Requirement 6 preconditions

```typescript
export interface DonorManifestEntry { /* mirrors packages/donors/assets/manifest.json "donors" entries */ }

export interface DonorTemplate {
  id: string;
  segmentDurationSec: number;
  videoTimescale: number;
  hasAudio: boolean;
  initBytes: Uint8Array;
  segments: Uint8Array[]; // full .m4s bytes, moof+mdat
}

export type DonorIntegrityError = { kind: 'DonorIntegrityError'; file: string };

/** Pure: given manifest JSON (already read by the host) and donor bytes (already read by the host),
 *  constructs and hash-validates a DonorTemplate. Performs no I/O itself. */
export function loadDonorTemplate(
  manifest: { schemaVersion: 1; donors: Record<string, DonorManifestEntry> },
  donorId: string,
  initBytes: Uint8Array,
  segmentBytes: Uint8Array[],
): DonorTemplate | DonorIntegrityError;
```

`loadDonorTemplate` is the only place that reads the `donors` section — never `samples` — and it recomputes every SHA-256 against the manifest before returning a `DonorTemplate`, so a `DonorTemplate` value reaching the Grafter has already been integrity-checked once at load time; the Grafter re-checks at graft time per Requirement 6.4, since manifest and bytes are two independently supplied arguments that a buggy or malicious host could still desynchronize between load and graft.

### 6. Grafter — `graftGhostStream` (`core/src/graft.ts`) — Requirements 6, 7; backbone of Property P2

```typescript
export type GraftError =
  | { kind: 'UnknownDonorError'; donorId: string }
  | { kind: 'DonorIntegrityError'; file: string }
  | { kind: 'SegmentCountMismatchError'; recipeCount: number; donorCount: number }
  | { kind: 'WrongDonorForFaultError'; donorId: string; faultExperiment: string }
  | { kind: 'BaseShiftTooSmallError'; requiredMinimum: Rational };

export interface GhostStreamOutput {
  playlist: ParsedPlaylist;   // allowlisted tags only
  initSegment: Uint8Array;
  mediaSegments: Uint8Array[]; // mdat payload byte-for-byte equal to DonorTemplate.segments
  quantizationErrors: Rational[]; // per segment
}

/** The ONLY two inputs this module accepts (Architecture Invariant 1). No telemetry, Comparator,
 *  Recipe_Extractor, or customer-parsing module is imported by this file (checked by an
 *  automated import-graph test, Requirement 6.5). */
export function graftGhostStream(recipe: TimelineRecipe, donor: DonorTemplate): GhostStreamOutput | GraftError;
```

- Every `GhostStreamOutput.mediaSegments[i]`'s `mdat` payload is a byte-for-byte copy of `donor.segments[i]`'s `mdat` payload (Requirement 7.1); only the `moof`/`traf`/`tfhd`/`tfdt`/`trun` boxes around it are regenerated from `recipe` (Requirement 7.2). This single fact — the function's only two parameters, and the only bytes it is allowed to echo back are the donor's — is exactly what Property P2 probes by fuzzing customer-side bytes while keeping timing fixed and asserting the output `mdat` hashes never move.
- The playlist is regenerated strictly from the Requirement 7.3 allowlist with donor-relative URIs (`init.mp4`, `s1.m4s`, ...); no customer filename or CDN URL is representable in `GhostStreamOutput` because `TimelineRecipe` never carried one in (Requirement 6.7).
- `donorId !== 'donor-av-beat'` for an `f3` recipe is rejected before any timing math runs (Requirement 10.6); a recipe `baseShift` smaller than `computeCommonOriginAndBaseShift`'s minimum, or not an integer multiple of `1/gcd(timescales)`, is rejected with `BaseShiftTooSmallError` naming the minimum (Requirement 10.9).
- `graftGhostStream` is a pure function of its two arguments: same recipe + same donor bytes twice ⇒ byte-identical `GhostStreamOutput` (Requirement 7.7), which Property P2's "verifier returns `pass`" clause and Property P3's pack-rebuild clause both lean on.

### 7. Fault_Experiment presets (`core/src/presets/f1.ts` … `f5.ts`) — Requirements 8-12

Each preset module exports a pure recipe builder plus the one analysis function the requirement names:

```typescript
// f1.ts
export function buildF1Recipe(): TimelineRecipe; // tfdt starts 0, 3.25, 5.25, 7.25s on donor-video-2s, no discontinuity
export function analyzeF1Hole(output: GhostStreamOutput): { start: Rational; end: Rational; evidenceLayer: 'structural' };

// f2.ts
export function buildF2Recipe(targetSegmentIndex: number): TimelineRecipe;         // phantom gap
export function buildF2CounterExampleRecipe(targetSegmentIndex: number): TimelineRecipe; // genuinely missing segment

// f3.ts
export function buildF3Recipe(offset: Rational, drift: Rational): TimelineRecipe; // donor-av-beat only
export function analyzeAvDelta(output: GhostStreamOutput): Rational[]; // per segment, signed

// f4.ts
export function buildF4Recipe(extinfOverrides: Rational[], mediaDurationOverrides: bigint[]): TimelineRecipe;
export function analyzeBounds(output: GhostStreamOutput): { playlistBounds: Rational[]; mediaBounds: Rational[] };

// f5.ts
export function buildF5AbsorbedJumpRecipe(): TimelineRecipe; // +30.0s
export function buildF5BoundaryRecipe(): TimelineRecipe;     // +2.00s, == donor segment duration
```

`analyzeF1Hole`, `analyzeAvDelta`, and `analyzeBounds` are pure post-graft analyses tagged `structural` per their requirements; they feed the Workbench's timeline conduit and the Issue_Generator's structural-evidence section but make no playback claim themselves (Architecture Invariant 2 — only the Comparator and Telemetry_Collector may claim player/observable evidence). F1/F2/F4/F5 are concrete fixed-value presets (Requirement 8.1, 9.1, 11.1, 12.1/12.2) and are tested with example-based unit tests per the prework; F3's `buildF3Recipe`/`analyzeAvDelta` generalize over arbitrary signed `offset`/`drift` and are exactly what Property P6 exercises.

### 8. Patch_Engine (`core/src/patch.ts`) — Requirement 13; backbone of Property P5

```typescript
export interface PatchDiff { field: string; before: unknown; after: unknown; }
export type PatchError = { kind: 'PatchError'; target: string };

export function applyCandidatePatch(
  output: GhostStreamOutput,
  faultExperiment: 'F1' | 'F2' | 'F3' | 'F4' | 'F5',
  target: { segmentIndex?: number; trackId?: number },
): { output: GhostStreamOutput; diff: PatchDiff } | PatchError;
```

Each `faultExperiment` maps to exactly one transform: F1 inserts one `#EXT-X-DISCONTINUITY` before the targeted segment, F2 removes one `#EXT-X-GAP`, F3 sets the audio offset so `AV_Delta` becomes `0` for the targeted segments, F4 corrects one `EXTINF` value, F5 inserts one discontinuity tag. `applyCandidatePatch` never touches `mdat` bytes or non-targeted tracks/segments, and applying it to an already-patched output is a no-op (`output` unchanged, `diff` reports no change) — this idempotence plus single-field isolation is Property P5 verbatim.

### 9. Provenance_Verifier (`core/src/provenance.ts`) — Requirement 14; backbone of Property P2 (provenance side)

```typescript
export interface CheckResult { file: string; check: string; pass: boolean; detail?: string; }
export interface MediaProvenanceReport {
  overall: 'pass' | 'fail';
  checks: CheckResult[];
  publicTimingDisclosure: PublicTimingDisclosure;
  baseShift: { seconds: Rational; perTrackTicks: Record<number, string> }; // string = bigint.toString()
  statement: string; // fixed wording: "Media Provenance Report... not a cryptographic proof against timing side channels"
}

export function verifyProvenance(
  output: GhostStreamOutput,
  recipe: TimelineRecipe,
  donor: DonorTemplate,
  manifestEntry: DonorManifestEntry,
  launcherHtml?: string, // when present, Requirement 14.9 decodes & compares embedded base64 segments
): MediaProvenanceReport;
```

Four check families run every time: (a) per-segment output `mdat` SHA-256 vs. `manifestEntry.segments[i].mdatSha256`; (b) byte-for-byte comparison of the supplied playlist/init against a fresh `graftGhostStream` + `generatePlaylist` regeneration from the same `recipe`/`donor` (this is why Requirement 7.7's determinism matters — the verifier's regeneration must match the original, not merely be self-consistent); (c) a box/string scan across every output file and generated log for anything outside the Requirement 7.3/16.1 allowlists, including `udta`, `meta`, and any string that looks like a filename or URL; (d) when `launcherHtml` is supplied, base64-decoding every embedded segment and comparing it byte-for-byte against the matching `GhostStreamOutput` segment and the manifest hash. Any failing check flips `overall` to `fail` and lists every failing file/check (Requirement 14.5/14.6); identical inputs twice yield byte-identical report JSON (Requirement 14.7) because every sub-check is a pure function of its inputs.

### 10. Hash_Codec (`core/src/hash-codec.ts`) — Requirement 15; backbone of Property P3 (codec side)

```typescript
export type HashDecodeError = { kind: 'HashDecodeError'; reason: 'malformed' | 'truncated' | 'unknown-version' };
export type EncodeResult = { kind: 'preset'; code: string } | { kind: 'self-contained'; hash: string } | { kind: 'exceeds-budget' };

export function encodeRecipe(recipe: TimelineRecipe, builtInPresets: readonly TimelineRecipe[]): EncodeResult;
export function decodeHash(hash: string): TimelineRecipe | HashDecodeError;
```

`encodeRecipe` first checks structural equality against `builtInPresets` (F1-F5 canonical recipes) to emit a short preset code; otherwise it base64url-encodes `canonicalRecipeJson` with a version prefix, and returns `exceeds-budget` past 2048 characters (Requirement 15.3) rather than silently truncating. `decodeHash` always returns `normalizeRecipe`'s output, so `decodeHash(encodeRecipe(r)) === r` (Requirement 15.5) and decoding never starts playback on a malformed/truncated/unknown-version hash (Requirement 15.6) — it returns `HashDecodeError` instead.

### 11. Pack_Builder (`core/src/pack.ts`) — Requirement 16; backbone of Property P3 (ZIP side)

```typescript
export interface PackManifest {
  runtime: { bundled: boolean; files: Array<{ path: string; bytes: number; sha256: string }> };
  // plus fixed pack paths; see Data Models
}

export type PackError =
  | { kind: 'RuntimeNotBundledError' }
  | { kind: 'PackAllowlistError'; entry: string };

export function buildPack(
  recipe: TimelineRecipe,
  output: { broken: GhostStreamOutput; patched: GhostStreamOutput },
  report: MediaProvenanceReport,
  senderExpectation: SenderExpectation,
  runtimeBundle?: Record<string, Uint8Array>,
): Uint8Array; // ZIP bytes

export function extractPack(zip: Uint8Array): {
  recipe: TimelineRecipe;
  runtimeBundle: Record<string, Uint8Array>; // {} when pack-manifest.json has bundled:false
} | PackError;
```

- `buildPack` never imports anything from `@ghost-stream/web` (Requirement 16.10, checked by the same import-graph test style as Requirement 6.5) and treats every `runtimeBundle` value as an opaque `Uint8Array` — Core has no `hls.js` dependency and no knowledge of what the bytes are, which is exactly how one `Pack_Builder` serves both the Workbench's real pinned runtimes and the PBT suite's deterministic stub bytes without Core depending on either.
- ZIP entries are written with `fflate`'s synchronous deterministic API, sorted by path (including `runtime/` entries sorted by key independent of the `Record`'s insertion order, Requirement 16.2), a fixed `mtime`, and a fixed compression level, so the same `(recipe, runtimeBundle content)` pair — on any host `TZ` — produces byte-identical ZIP bytes (Requirement 16.3) and `extractPack` ∘ rebuild is idempotent (Requirement 16.4).
- `senderExpectation` is written to its own ZIP section and is never read by `buildPack`'s own call into `graftGhostStream` (it isn't even passed to the Grafter call site) — this keeps Requirement 16.7 structurally true rather than true by convention.
- `launcher.html` generation (below) is part of `buildPack`'s output; `extractPack` rejects any ZIP entry outside the fixed-path allowlist plus `runtime/*`, any segment whose hash does not match the manifest, or a `launcher.html` whose embedded bytes disagree with the matching segment (Requirement 16.6).

**`launcher.html` generation — classic, non-module, zero-network.** The Pack_Builder renders one static HTML file containing:
1. A classic inline `<script>` (no `type="module"`) that defines a plain object literal `window.__GHOST_PACK__ = { recipe: {...}, playlists: {...}, segments: { "s1.m4s": "<base64>", ... } }` — JSON-serializable data only, no `import`/`import()` anywhere in the file.
2. One or more classic `<script src="runtime/hls.min.js"></script>` / `<script src="runtime/hls-v16.min.js"></script>` tags using paths relative to the ZIP root (never `http:`, `https:`, or `file:` absolute URLs), only emitted when `runtimeBundle` was supplied; when it was omitted, the Launcher instead renders a local diagnostic `"player runtime not bundled"` and no `<script src>` at all (Requirement 16.8).
3. A final classic `<script>` that hydrates the Virtual_FS directly from `window.__GHOST_PACK__` (base64-decoding each segment with the browser's built-in `atob`, no fetch) and boots whichever pinned `hls.js` global (`window.Hls`) the embedded script made available, wiring it to the same in-memory Virtual_Loader pattern Core defines a factory for (see Virtual_FS below) — so `file://` playback never calls `fetch()` or `XMLHttpRequest` and never resolves a non-relative URL (Requirement 16.5/16.13). This structure is also what Requirement 16.14's headless-Chromium test (run in the Workbench's test suite, not Core's, since it needs a real browser) checks end-to-end.

### 12. Issue_Generator (`core/src/issue.ts`) — Requirement 17

```typescript
export function renderIssueMarkdown(input: {
  hlsVersion: string; playerConfig: Record<string, unknown>; recipeLink: string;
  evidence: Array<{ layer: 'structural' | 'player' | 'observable'; text: string }>;
  candidatePatchDiff: PatchDiff;
}): string;
```

Every evidence item is prefixed with its `Evidence_Layer` label; if `evidence` contains no `player` or `observable` item for the fault, the rendered Markdown states the fault is "structurally present and not observed" and the word "reproduced" never appears in that section (Requirement 17.4) — enforced by a template branch, not a string replace, so there is no path that could accidentally emit the forbidden word. Rendering is a pure function of its input record, so calling it twice with equal input yields byte-identical Markdown (Requirement 17.6).

### 13. Virtual_FS / Virtual_Loader (`packages/web/src/virtual-fs/`) — Requirement 19

```typescript
export type VirtualFS = Map<string, Uint8Array>; // relative URI -> bytes

export class VirtualLoader implements Hls.Loader<Hls.LoaderContext> {
  constructor(private fs: VirtualFS) {}
  load(context, config, callbacks) {
    const path = normalizeToVfsPath(context.url); // strips scheme/host for absolute http(s) URIs, Req 19.3
    const bytes = this.fs.get(path);
    if (!bytes) { callbacks.onError({ code: 404, text: `missing URI: ${path}` }, context, null, stats); return; }
    callbacks.onSuccess({ url: context.url, data: bytes.buffer }, stats, context, null);
  }
  abort() {} destroy() {}
}
```

`normalizeToVfsPath` + the present/absent branch is exactly the pure logic Property-adjacent core-level tests exercise (per the prework, a property test outside the six named ones): for any URI present in the map, `load` succeeds with those bytes; for any URI absent, it fails locally with a diagnostic naming that URI and issues no network call (Requirement 19.1/19.2). `hls.js` is instantiated once per player with its own `VirtualLoader` instance (`pLoader: VirtualLoader` config), satisfying Requirement 20.3 together with the player-independence rule below.

### 14. Pinned runtimes, independent players, Telemetry_Collector, Comparator (`packages/web/src/player/`) — Requirements 20, 21

- Two thin wrapper modules, `runtime-1613.ts` and `runtime-174.ts`, each `import Hls from 'hls.js'` / `import Hls from 'hls-v16'` (the aliases already declared in `packages/web/package.json`) and assert `Hls.version === '1.6.13' | '1.7.4'` at construction time (Requirement 20.2).
- `createPlayerInstance(runtime, mediaElement)` always builds a fresh `Hls` instance, a fresh `<video>`/`<audio>` element, and a fresh `VirtualLoader`; nothing in the Workbench ever calls `.currentTime =` or `.seek()` on one player from a handler attached to another (Requirement 20.4) — this is enforced by keeping each `PlayerSession` object's event handlers closed over only its own player reference.
- `Telemetry_Collector` is a small ring buffer keyed by `(runtime, Evidence_Layer)`; every stored `TelemetryRecord` carries exactly one `EvidenceLayer` tag (`structural` is written by Core's analysis functions, `player` by `hls.js` event handlers, `observable` by `requestVideoFrameCallback`). When `requestVideoFrameCallback` is absent, the `observable` layer is marked `unavailable` and `player` recording continues (Requirement 21.6).
- `Comparator` is the *only* module that is handed both a `Sender_Expectation` value and a live `TelemetryRecord` stream; `Grafter`/`graftGhostStream` imports nothing from this module (Requirement 6.5's import-graph test also asserts this edge is absent) and no `TelemetryRecord` is ever serialized into a `TimelineRecipe` or `GhostStreamOutput` (Requirement 21.5).

### 15. Sender mode / Recipient blind replay UI (`packages/web/src/app/`) — Requirements 18, 22

- `SenderWorkbench`: three-pane layout (quarantine / conduit / donor chamber). On mount it loads `sample-confidential-board` and the built-in F1 `GhostStreamOutput` into the `VirtualFS` from bundled static assets and renders an always-enabled "Play comparison" control (`InstantComparison`) — two independent `PlayerSession`s, left reading the sample's own playlist/segments, right reading the F1 ghost output, both already in the `VirtualFS` with no user action beyond the one click (Requirement 18.8/18.9).
- A single `disclosureConfirmed: boolean` piece of state gates exactly three actions — URL hash copy, ZIP download, Issue Markdown — and nothing else; playback, the conduit, and the evidence view read no such flag (Requirement 18.5/18.10). This two-state gate is modeled as a small reducer so "confirmed" and "unconfirmed" are the only reachable states, which is what the example-based interaction tests in the Testing Strategy assert directly.
- `RecipientReplay`: a four-state sequence (`loading → replaying → revealing → compared`). While in `loading`/`replaying`, the component tree has no reference to `senderExpectation` in its props/state at all (not merely hidden by CSS) — `Sender_Expectation` is fetched into a React Query/state slice only on the transition into `revealing`, which is how Requirement 22.2 ("SHALL NOT render... in the page DOM") is made structurally true rather than enforced by a visibility toggle.

### 16. `@ghost-stream/mcp-server` (`packages/mcp-server/src/index.ts`) — Requirement 23

```typescript
// Exactly three tools, each a thin adapter over @ghost-stream/core:
server.tool('inspect_public_recipe', { path | json | hash }, () => ({ recipe, faultExperiment, publicTimingDisclosure }));
server.tool('graft_from_recipe', { recipe, donorId }, () => ({ files: [{ path, bytes, sha256 }, ...] }));
server.tool('verify_sanitization', { packPath }, () => mediaProvenanceReport);
```

Every tool funnels its input through `normalizeRecipe`/`extractPack`/`loadDonorTemplate` before touching anything else, so a non-`.zip`/`.json` path or a ZIP failing Requirement 16.6's allowlist check returns a typed error without echoing any out-of-allowlist byte or filename (Requirement 23.5). Every response is built from a fixed field allowlist (recipe fields, report fields, hashes, counts) and truncated/rejected past 64 KiB (Requirement 23.6). `packages/mcp-server/package.json` already restricts dependencies to `@ghost-stream/core` and `@modelcontextprotocol/sdk` (Requirement 23.7); implementation will additionally need a `@ghost-stream/donors` workspace dependency so `graft_from_recipe` can resolve donor asset bytes from disk — noted here as a build-time wiring gap, not a Core concern.

### 17. Frankenstein Surgical Stage, Progressive Disclosure & Kiro Chimera Lab (`packages/web/src/ui/`, `conduit/`, `export/`) — Requirement 31

To transform the Workbench from a flat protocol debug sheet into a cohesive, memorable **Surgical Darkroom** product experience (following `.kiro/steering/ui-design.md`) without violating any Core/Telemetry privacy or honesty invariant:

1. **Theme & Typographic Tokens (`packages/web/src/index.css`)**:
   - Update canvas tokens to deep surgical obsidian (`#08090c`), elevated trays (`#10131a`), crisp `1px solid #1e2430` hairlines, spectral bio-teal (`#2dd4bf`), arterial crimson (`#f43f5e`), and suture emerald (`#34d399`), removing busy 32px blueprint grids and sweeping full-screen CRT scanlines.
   - Enforce two system font stacks (Neo-Grotesk UI sans with `tabular-nums` + Monospace strictly for M3U8 diffs, `tfdt` ticks, SHA-256 digests, and MCP JSON), sentence-case `<h1>`/`<h2>` headings with zero `.eyebrow` uppercase kickers above section titles, no em-dashes in newly authored UI copy (`VALUE_SENTENCE`: `'Reproduce confidential video bugs on a safe Ghost body without exposing a single frame.'`), and a strict `>= 13px` (`0.8125rem`) floor above the fold.
   - Use explicit CSS transitions (`160ms–220ms cubic-bezier(0.22, 1, 0.36, 1)` on `transform`, `opacity`, `border-color`, `box-shadow`, never `transition: all`) and preserve `@media (prefers-reduced-motion: reduce)`.

2. **Above-the-Fold Surgical Stage (`app-shell.tsx`, `chamber-left.tsx`, `conduit-center.tsx`, `chamber-right.tsx`, `live-lanes.tsx`)**:
   - **Compact Single-Row Header**: `Ghost Stream` wordmark (`20px` bold) + mode status on the left; `OpenPackButton` + `CrossOriginCounter` on the right. `RuntimeSwitcher` moves out of `<header>` into `ExperimentPanel`'s scenario toolbar (highlighted in `F5`), keeping `[data-testid="runtime-1.7.4"]` and `[data-testid="runtime-1.6.13"]` mounted in `AppShell` for Requirement 20.1.
   - **Bundled Art-Directed Posters & Domain HUD Overlays (`pointer-events: none`)**:
     - `ChamberLeft` imports `../assets/art/confidential-boardroom.webp` (`data-testid="art-confidential-poster"`) as an idle/staging `16:9` backdrop inside `[data-testid="video-slot-left"]` that smoothly cross-fades to `opacity: 0` (`data-active="false"`) once `engineView.left.phase` enters active playback so real `<video>` frames remain 100% unobstructed, paired with a translucent **Corporate Confidential Broadcast HUD** (`INTERNAL LIVE · Q4 REVENUE BRIEFING`, `corp-live.internal` watermark) pulsing crimson when an unpatched buffered hole is active.
     - `ChamberRight` imports `../assets/art/ghost-vessel.webp` (`data-testid="art-ghost-poster"`) as a matching idle/staging `16:9` backdrop inside `[data-testid="video-slot-right"]` (cross-fading to `opacity: 0` during active playback), paired with a bio-teal **Spectral Ghost Calibration Reticle** (`SYNTHETIC GHOST BODY · 0 PRIVATE PIXELS`).
     - `ChimeraKiroLab` imports `../assets/art/chimera-spine.webp` (`data-testid="art-chimera-spine"`) as a `16:9` anatomical visual header/plate alongside the 5-Organ Chimera Architecture diagram. All three `.webp` assets are bundled statically by Vite on the same origin (`0 cross-origin requests`).
   - **Frankenstein Surgical Suture Bridge (`ConduitCenter` / `graft-conduit.tsx`)**:
     - Replaces the narrow vertical pipe with a rich horizontal-flow inline SVG anatomy diagram fitting the `16:9` monitor height: an upper crimson severed branch (`mdat`, `udta/meta`, `filenames`, `CDN URLs` → `✕ Blocked locally`) and a lower bio-teal 4-vertebrae spine branch (`EXTINF`, `tfdt`, `sample durations`, `discontinuity / gap flags` → `⚡ Stitched to Ghost`) whose gap between Seg 1 and Seg 2 renders a crimson electrical fracture arc when `!patchApplied` and emerald surgical cross-stitches (`╳─╳─╳`) when `patchApplied`.
     - Wraps the verbose per-segment 3-lane `SourceStrips` inside `<details data-testid="conduit-inspector-drawer">` (collapsed by default) so initial stage height fits comfortably in `1440×900` while preserving every `conduit-*` DOM node and `data-testid` for unit tests and on-demand inspection.
   - **Horizontal 4-Vertebrae X-Ray Spine (`LiveLanes`)**:
     - Renders a full-width horizontal `0.0s — axisEndS` spine bar (`data-testid="xray-spine"`) directly inside `<section data-testid="live-lanes">`, plotting Seg 1–4 vertebrae, the `[2.00, 3.25)` crimson fracture chasm (or emerald `╳─╳─╳` suture bridge when `patchApplied`), and real-time `left` / `right` `mediaTime` playhead needles read strictly from `Telemetry_Collector`.
     - Houses the 4 detailed lane blocks (`lane-expected`, `lane-sampled`, `lane-buffered`, `lane-presented`) inside `<details data-testid="live-lanes-drawer">` right below the visual spine.

3. **One-Click Blind Replay Entry & 3-Tab Forensic/Chimera Studio (`disclosure-gate-panel.tsx`, `experiment-panel.tsx`, `chimera-kiro-lab.tsx`)**:
   - **Immediate Share & Blind Replay Closure**: `ExperimentPanel` mounts `<DisclosureGateSlot faultId={selected} />` at the top of the studio (immediately below `LiveLanes`) so users do not scroll past raw tables to share. Inside `DisclosureGate`, add `<button data-testid="enter-blind-replay">` (disabled whenever `!gate.confirmed`, enabled when `gate.confirmed`) which encodes `active.recipe` via `encodeRecipe(active.recipe)` and sets `window.location.hash = encoded` (triggering `HashChangeEvent` if needed) to enter the 4-state `RecipientView` in one click.
   - **3-Tab ARIA `tablist` (`data-testid="studio-tabs"`)** with panels kept mounted in the DOM using the HTML `hidden` attribute when inactive (preventing state loss and keeping existing `experiments.test.tsx` DOM queries fast and deterministic):
     - `tab-scenarios` (default active): `ExperimentSelector` (`F1`–`F5`) with human-readable scenario titles, `RuntimeSwitcher` (`1.7.4` vs `1.6.13`), `Structural findings` + `Candidate patch` cards, and the live `F2`/`F4`/`F5` experiment view slot.
     - `tab-chimera-kiro`: new `ChimeraKiroLab` component (`packages/web/src/ui/chimera-kiro-lab.tsx`) rendering:
       1. **5-Organ Frankenstein Chimera Diagram** (`data-testid="chimera-diagram"`): 5 stitched subsystems (`ISO-BMFF Binary Surgeon`, `Rational Clock Math`, `Virtual_FS & Dual hls.js MSE`, `rVFC & WebAudio Telemetry`, `Kiro Recipient MCP`) with live active-organ indicators driven by Workbench playback/patch state.
       2. **Live Kiro MCP Tool Preview** (`data-testid="kiro-mcp-preview"`): interactive switcher across the 3 recipient MCP tools (`inspect_public_recipe`, `verify_sanitization`, `graft_from_recipe`), computing real deterministic JSON responses in memory from `@ghost-stream/core` (`normalizeRecipe`, `extractPublicTimingDisclosure`, `verifyProvenance`, `graftGhostStream`) on the currently selected preset recipe and public donor—zero Node I/O, zero customer inputs—alongside `.kiro/settings/mcp.json` snippet and P1–P6 `fast-check` guardrail summary.
     - `tab-provenance`: `Public timing disclosure` (`disclosure-*`), `EvidenceLedger` (`evidence-ledger`), and `RuntimeStatus` (`runtime-status`).

## Data Models

```typescript
// Shared primitive
interface Rational { readonly num: bigint; readonly den: bigint; }

type EvidenceLayer = 'structural' | 'player' | 'observable';

interface PublicTimingDisclosure {
  schemaVersion: 1;
  items: Array<{ field: string; value: string }>; // every timing value that would leave the sender machine
}

interface SenderExpectation {
  structuralPredictions: Array<{ faultExperiment: string; prediction: string }>;
  senderObservations: Array<{ evidenceLayer: EvidenceLayer; record: unknown }>;
  // Never read by graftGhostStream; see Pack_Builder.
}

interface TelemetryRecord {
  evidenceLayer: EvidenceLayer;
  runtimeVersion: '1.6.13' | '1.7.4' | null; // null for structural records
  timestamp: number;
  kind: 'mediaTime' | 'presentationTime' | 'waiting' | 'bufferedRange' | 'timestampOffset' | 'hlsEvent' | 'fragGap' | 'loaderError';
  payload: Record<string, unknown>;
}

// Donor manifest, mirroring packages/donors/assets/manifest.json exactly
interface DonorManifest {
  schemaVersion: 1;
  donors: Record<string, DonorManifestEntry>;
  samples: Record<string, DonorManifestEntry>; // Grafter is never given a samples entry
}
interface DonorManifestEntry {
  id: string; version: string; segmentDurationSec: number; videoTimescale: number; hasAudio: boolean;
  totalBytes: number; initBytes: number; initSha256: string;
  segments: Array<{ file: string; bytes: number; mdatSha256: string }>;
  notes: string;
}

// pack-manifest.json inside a Repro_Pack ZIP
interface PackManifestJson {
  schemaVersion: 1;
  recipeFile: 'recipe.json';
  playlists: { broken: string; patched: string };
  segments: { broken: string[]; patched: string[] };
  reportFile: 'media-provenance-report.json';
  senderExpectationFile: 'sender-expectation.json';
  launcherFile: 'launcher.html';
  runtime: { bundled: boolean; files: Array<{ path: string; bytes: number; sha256: string }> };
}
```

`TimelineRecipe`, `DonorTemplate`, `GhostStreamOutput`, `GraftError`, `MediaProvenanceReport`, and the error unions are defined above alongside the component that owns them; they are repeated here only by reference to avoid drift between two copies of the same type.


## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system—essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Requirements 24-29 already name and specify six required `fast-check` properties, P1-P6. The properties below restate each one as a universally-quantified statement over the Core components defined above, and the prework/property-reflection above shows how the remaining testable functional criteria (Requirements 1-23) collapse into these six without residue — no seventh property is introduced, and none of P1-P6 is split further.

### Property 1: Rational boundary preservation and bounded, non-accumulating rounding

For all generated segment-duration lists, timescale pairs (including 1000, 48000, 90000, and 44100), and 64-bit `tfdt` values, converting a boundary between timescales through `Timeline_Arithmetic.toTimescale` preserves the boundary exactly whenever the exact rational boundary is an integer in the target timescale; the absolute `Quantization_Error` at every index of a boundary sequence up to length 1000 is at most 0.5 tick of the target timescale regardless of index; writing then parsing a version-1 `tfdt` returns the identical `BigInt` for every value from 0 to 2^64 - 1; and converting a rational from timescale A to B and back to A returns a value within `(A + B) / (2B)` ticks of timescale A (within 1 tick of the coarser timescale `min(A, B)`, and within 1 tick of A whenever `B >= A`).

**Validates: Requirements 24.1, 24.2, 24.3, 24.4, 24.5, 24.6, 1.3, 1.4, 2.4, 4.1, 4.2, 4.3, 4.4, 4.6, 4.7**

### Property 2: Media provenance and privacy invariance

For all generated customer fixtures that share an identical timing structure but differ arbitrarily in `mdat` bytes, filenames, CDN domains, and `udta`/`meta` box contents, `Recipe_Extractor.extractRecipe` yields an identical canonical recipe; grafting that recipe onto a `DonorTemplate` with `graftGhostStream` yields a `Ghost_Stream_Output` whose per-segment `mdat` SHA-256 values equal the donor manifest values; the output contains none of the injected filenames, CDN domains, or private box contents as byte substrings; and `Provenance_Verifier.verifyProvenance` returns an overall `pass` for every such fixture.

**Validates: Requirements 25.1, 25.2, 25.3, 25.4, 25.5, 25.6, 5.2, 6.1, 6.2, 6.3, 6.4, 6.6, 6.7, 7.1, 7.7, 14.1, 14.2, 14.3, 14.5, 14.7, 14.8, 14.9**

### Property 3: Recipe normalization, hash round trip, and ZIP idempotence

For all generated recipes, `normalizeRecipe` applied twice equals `normalizeRecipe` applied once, and any two logically-equivalent recipes (different key order, equal rationals in different representations) normalize to byte-identical canonical JSON; for all such recipes, decoding `Hash_Codec.encodeRecipe`'s output with `decodeHash` returns the normalized recipe; for all such recipes and a deterministic stub `runtimeBundle`, `Pack_Builder.buildPack` run twice produces byte-identical ZIP files, `buildPack` with the `runtimeBundle` parameter omitted twice produces byte-identical ZIP files containing no `runtime/` entry and `"bundled": false`, and `buildPack` run under every permutation of the `runtimeBundle` key insertion order produces byte-identical ZIP files; and for all such recipes, extracting the recipe and `runtime/` entries from a built ZIP with `extractPack` and rebuilding with those extracted entries as the `runtimeBundle` produces a ZIP byte-identical to the original.

**Validates: Requirements 26.1, 26.2, 26.3, 26.4, 26.5, 26.6, 26.7, 26.8, 26.9, 5.1, 5.3, 5.4, 5.5, 15.1, 15.2, 15.4, 15.5, 15.7, 16.1, 16.2, 16.3, 16.4, 16.8, 16.9, 16.10**

### Property 4: ISO-BMFF parser robustness

For all generated valid segments (1 to 4 tracks, 1 to 3 `traf` boxes per `moof`, 1 to 3 `trun` boxes per `traf`, `tfdt` versions 0 and 1), parsing then serializing then parsing with `ISOBMFF_Parser`/`ISOBMFF_Serializer` produces a structure equal to the first parse, and the parsed per-track sample counts and duration sums equal the generator's inputs; for all byte buffers formed by truncating a valid segment at any offset or by mutating box sizes and types, the parser either returns a structure or a typed `ParseError` whose offset is at most the input length, terminates after a number of box reads proportional to the input length, and throws no untyped exception.

**Validates: Requirements 27.1, 27.2, 27.3, 27.4, 27.5, 27.6, 1.1, 1.2, 1.5, 1.6, 1.7, 1.8, 2.1, 2.2, 2.3, 2.5**

### Property 5: Candidate patch idempotence and isolation

For all generated `Ghost_Stream_Output` values and each applicable `Candidate_Patch`, applying `Patch_Engine.applyCandidatePatch` twice equals applying it once; the byte-level and field-level diff between the input and the patched output is limited to the single targeted field; non-target tracks, non-target segments, and every `mdat` payload byte are identical between input and output; and the structured diff returned lists exactly one changed field.

**Validates: Requirements 28.1, 28.2, 28.3, 28.4, 28.5, 13.1, 13.2, 13.3, 13.4**

### Property 6: A/V offset and drift invariance

For all generated A/V streams (including track timescale pairs 90000 and 48000) and shift values `d`, shifting the `tfdt` of all tracks by the same `d` leaves every segment `AV_Delta` unchanged after `Common_Origin` subtraction; shifting only the audio track by `d` changes every segment `AV_Delta` by exactly `+d` as an exact rational, and shifting only the video track by `d` changes it by exactly `-d`; for streams with progressive drift, the `AV_Delta` difference between consecutive segments equals the drift value; for streams with a negative offset, a negative drift, or both — including values that make the unshifted audio `tfdt` negative — every output `tfdt` of every track is at least 0, `baseShift` is identical across all tracks, is the smallest integer multiple of `1/gcd(all track timescales)` seconds that makes every output `tfdt` at least 0, and is 0 when no unshifted `tfdt` is negative; and every segment `AV_Delta` after `baseShift` equals exactly `offset + drift × k` for segment index `k`, the same value the stream would have without `baseShift`.

**Validates: Requirements 29.1, 29.2, 29.3, 29.4, 29.5, 29.6, 29.7, 29.8, 1.9, 4.5, 4.8, 4.9, 4.10, 7.4, 7.5, 10.1, 10.2, 10.3, 10.4, 10.5, 10.7, 10.8, 10.9, 10.11**

## Error Handling

Every failure mode in `@ghost-stream/core` is a typed, discriminated-union return value, never a thrown exception — this is what lets Property P4 assert "no untyped exception" and what lets the Workbench and MCP server pattern-match on `error.kind` instead of wrapping every call in `try`/`catch`. The single exception is genuinely unreachable states (a `switch` over a closed union falling through); those remain `assertNever`-style compile-time checks, not runtime error handling.

| Layer | Error type | Carries | Raised by | Consumed by |
|---|---|---|---|---|
| ISO-BMFF | `ParseError` | byte offset, box type | `parseInitSegment`/`parseMediaSegment` on oversized/overdeep/missing-child boxes (Req 1.8) | Recipe_Extractor (aborts extraction), PBT P4 |
| HLS | `HlsParseError` | line number | `parsePlaylist` on missing `#EXTM3U` / dangling `EXTINF` (Req 3.5) | Recipe_Extractor, Workbench error toast |
| Timeline | `RangeError` | track ID, offending tick value | `computeCommonOriginAndBaseShift` when no baseShift keeps a track in `[0, 2^64-1]` (Req 4.7) | Grafter (propagates), PBT P1/P6 |
| Recipe | `RecipeError` | field name | `normalizeRecipe` on unknown field/`schemaVersion` (Req 5.5), `extractRecipe` on missing `tfdt`/`EXTINF` (Req 5.6) | Hash_Codec decode, Pack_Builder read, MCP tools |
| Donor | `DonorIntegrityError` | file name | `loadDonorTemplate` and `graftGhostStream` on SHA-256 mismatch (Req 6.4) | Grafter, Provenance_Verifier, MCP `graft_from_recipe` |
| Grafter | `UnknownDonorError`, `SegmentCountMismatchError`, `WrongDonorForFaultError`, `BaseShiftTooSmallError` | donor ID / both counts / donor ID / required minimum | `graftGhostStream` on `samples`-section or unknown donor ID (Req 6.3), recipe segment count > donor count (Req 7.6), non-`donor-av-beat` F3 recipe (Req 10.6), under-sized recipe `baseShift` (Req 10.9) | Workbench "cannot build" state, MCP `graft_from_recipe` |
| Patch | `PatchError` | target description | `applyCandidatePatch` on a nonexistent segment/track/tag target (Req 13.5) | Workbench patch UI, PBT P5 |
| Provenance | `MediaProvenanceReport.overall === 'fail'` (not an exception — a value) | per-file/check list | `verifyProvenance` whenever any check fails (Req 14.6) | Workbench export gate, MCP `verify_sanitization` |
| Hash codec | `HashDecodeError` | `malformed \| truncated \| unknown-version` | `decodeHash` (Req 15.6) — playback never starts on this path | Workbench URL-open handler |
| Hash codec | `exceeds-budget` result | — | `encodeRecipe` past the 2048-char budget (Req 15.3) | Workbench, which redirects the user to the Repro_Pack export |
| Pack | `PackAllowlistError`, `RuntimeNotBundledError` | entry name / — | `extractPack` on a non-allowlisted entry or hash mismatch (Req 16.6); Workbench export flow when Pinned_Runtimes files are unavailable (Req 16.12) | Workbench export button, MCP pack ingestion |
| Virtual_Loader | local `onError` callback, never thrown | missing URI | `VirtualLoader.load` on an absent map key (Req 19.2) | `hls.js` error events → Telemetry_Collector (`player` layer) |
| MCP | typed tool error, no out-of-allowlist echo | — | any tool on a non-`.zip`/`.json` path or a pack failing Req 16.6 (Req 23.5) | Kiro IDE MCP client |

Two cross-cutting rules apply to every row above: (1) an error value is itself allowlist-safe — none of the `GraftError`, `RecipeError`, or `PackAllowlistError` variants carry raw customer bytes, only field/file/entry *names* that already passed through the same allowlist the happy path uses; (2) every "fail" is observable by the caller through a return value's discriminant, so the Workbench's disclosure-gated export buttons and the MCP server's response shaping can both decide what to show without re-deriving the failure.

## Testing Strategy

### Dual approach

Unit tests cover concrete examples, the fixed F1/F2/F4/F5 preset values, UI interaction states, and error conditions. Property tests (P1-P6, `fast-check`, `packages/core/tests/pbt`, minimum 100 iterations each, run via `pnpm test:pbt`) cover the universal arithmetic, parsing, patching, and privacy claims that Requirements 24-29 require. The two are complementary: property tests catch the input a hand-written example would never think to try (a `tfdt` one tick below `2^64`, a recipe whose rationals are equal but spelled with different numerators), while unit tests pin down the handful of named, fixed scenarios (the exact F1 jump values, the exact F5 `+2.00s` boundary) that a generator would otherwise have to be special-cased to hit reliably.

### Property-based tests (required, `@ghost-stream/core`)

Each property below is implemented as a single `fast-check` test tagged with the comment format `Feature: ghost-stream, Property N: <property text>`, using `fast-check` (already a `devDependency` of `packages/core`) and running at least 100 cases:

| Test file | Property | Generators (sketch) |
|---|---|---|
| `tests/pbt/p1-rational-boundaries.test.ts` | P1 | `fc.array(fc.bigUintN(64))` for durations; `fc.constantFrom(1000, 48000, 90000, 44100)` paired with `fc.nat()` for cross-timescale pairs; `fc.bigUintN(64)` for `tfdt` round trip |
| `tests/pbt/p2-privacy-invariance.test.ts` | P2 | A fixed-timing-structure fixture generator that independently randomizes `mdat` bytes (`fc.uint8Array`), filename/CDN strings (`fc.string`), and `udta`/`meta` box contents, holding every timing box fixed |
| `tests/pbt/p3-recipe-hash-zip.test.ts` | P3 | `fc.record` over `TimelineRecipe` fields (reduced/unreduced rational pairs for the equivalence clause), `fc.shuffledSubarray`/permutation generator for `runtimeBundle` key order, a small fixed deterministic stub `runtimeBundle` (two short byte arrays) so P3 never depends on the real `hls.js` bundles, per Requirement 26.7 |
| `tests/pbt/p4-isobmff-robustness.test.ts` | P4 | A segment-structure generator (track/`traf`/`trun` counts, `tfdt` version) for the valid-input half; a byte-mutation generator (`fc.subarray` truncation offsets, box-size/type mutators) for the fuzz half |
| `tests/pbt/p5-patch-idempotence.test.ts` | P5 | Generated `GhostStreamOutput` fixtures (built from `buildF1Recipe`..`buildF5*Recipe` plus randomized target indices) and `fc.constantFrom('F1','F2','F3','F4','F5')` for which patch to apply |
| `tests/pbt/p6-av-delta-invariance.test.ts` | P6 | `fc.constantFrom([90000,48000])` timescale pairs, signed `fc.integer()`-derived rationals for offset/drift (including values that force a negative pre-shift `tfdt`), `fc.array` of shift values `d` for the translation-law clauses |

`pnpm test:pbt` (already defined as `vitest run --dir tests/pbt` in `packages/core/package.json`) must execute all six and exit non-zero if any is missing or failing (Requirement 30.1); this is also what the existing `.kiro/hooks/pbt-on-core-save.json` hook re-runs on every save under `packages/core/src/`.

### Unit and integration tests

- **ISO-BMFF / HLS round trip (Requirement 2.2-2.3, 3.4, not one of P1-P6):** a small number of hand-built fixtures (one multi-track segment, one playlist with an unmodeled tag) run through parse→serialize/generate→parse and asserted equal, as a fast smoke check alongside the heavier P4 property.
- **F1/F2/F4/F5 fixed-value scenarios (Requirements 8, 9, 11, 12):** one example test per preset asserting the exact documented scalars (F1's `0, 3.25, 5.25, 7.25` and `[2.00, 3.25)` hole; F2's phantom-gap vs. missing-segment pair; F5's `+30.0s` absorbed vs. `+2.00s` boundary across both pinned `hls.js` builds).
- **Grafter import-graph test (Requirement 6.5, 16.10):** a static test that walks `graft.ts`'s and `pack.ts`'s import declarations (e.g. via the TypeScript compiler API or a simple AST grep) and fails if either imports any module under `telemetry/`, `comparator/`, `recipe/` (extractor), `isobmff`'s customer-parsing entry points, or `@ghost-stream/web`.
- **Virtual_Loader resolve/fail (Requirement 19.1-19.2):** a core-level property-style unit test (outside the six named properties) generating present/absent URI sets against a `VirtualFS` map.
- **`launcher.html` static shape (Requirement 16.5, 16.13):** a byte/text-pattern assertion over a generated Launcher — no `type="module"`, no `import`/`import(`, no `fetch(`, no `XMLHttpRequest`, no `<script src="http`/`https`/`file:`.
- **Launcher zero-network (Requirement 16.14):** a Workbench-side Playwright/Puppeteer test that opens a built `launcher.html` from a `file://` URL, asserts zero captured network requests and no console CORS error.
- **Pinned runtime wiring (Requirement 20.1-20.6):** Workbench integration tests asserting `Hls.version` for each pinned build, independent player teardown on switch, and that no handler calls `seek()`/`currentTime` across player instances.
- **Telemetry tagging and "reproduced" gating (Requirement 21.1-21.4, 21.6):** unit tests per event kind asserting exactly one `EvidenceLayer` tag, and a two-state test for the "reproduced" vs. "structurally present, not observed" label.
- **Sender/recipient UI state machines (Requirements 18, 22):** component tests for the two-state disclosure gate, the Instant_Comparison always-available control, and the recipient blind-replay sequence's "no `Sender_Expectation` reference before reveal" invariant (asserted by inspecting component props/state, not just DOM visibility).
- **MCP boundary tests (Requirement 23):** one test per tool for its success shape, its 64 KiB response cap, and its rejection of non-`.zip`/`.json` paths and non-allowlisted pack entries without echoing their content.
- **Build/CI smoke checks (Requirement 30):** `pnpm build` with `strict` TypeScript across all four packages; `pnpm verify:kiroween` (already implemented in `scripts/verify-kiroween.mjs`); `pnpm donors:build` run twice and diffed byte-for-byte (an integration check on the external `ffmpeg` pipeline in `packages/donors/scripts/build-donors.py`, not a Core property).

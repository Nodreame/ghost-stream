# Ghost Stream — Frontend Design & Frankenstein Theme Steering

Every UI component and stylesheet under `packages/web/` MUST follow these design and thematic rules alongside `product.md` and `architecture-invariants.md`:

## 1. Visual Direction: Surgical Darkroom & Function-as-Metaphor (`Frankenstein` × `Ghost Stream`)
- **Point of View**: Combine clinical optical/medical darkroom precision with an unmistakable **Frankenstein Dissection & Suture** visual narrative—credible enough that streaming engineers will use it on real production bugs, yet visually iconic within 3 seconds of opening.
- **Clean Atmospheric Canvas**: Use deep surgical obsidian (`#08090c`), elevated specimen trays (`#10131a`), and crisp `1px solid #1e2430` hairlines with subtle top-edge (`y = 0`) atmospheric radial lighting. Do NOT overlay busy graph-paper grids or continuous full-screen CRT scanline sweeps that compete with video frames and timeline fractures.
- **Purposeful Semantic Palette**:
  - **Spectral Bio-Teal (`#2dd4bf`)**: Ghost Donor identity, stitched timeline spine, and primary focus states.
  - **Arterial Crimson (`#f43f5e`)**: Strictly reserved for quarantined confidential source framing, severed private fields, and active timeline fractures/holes (`[2.00, 3.25)`).
  - **Suture Emerald (`#34d399`)**: Strictly reserved for applied single-variable surgical sutures (`+1 #EXT-X-DISCONTINUITY`) and zero-egress confirmation.
  - **High-Contrast Typography**: Primary `#f1f5f9`, muted `#94a3b8` (meeting WCAG AA `>= 4.5:1`; never faint unreadable micro-gray on dark backgrounds).

## 2. Three-Part Thematic Stage (Fitting Above the Fold on `1440×900`)
- **Single-Line Compact Header (`y = 0`)**: Give the **Ghost Stream** wordmark (`20px` bold, tight tracking) clear visual dominance on the left; keep only quiet mode status, `Open Repro Pack (.zip)`, and the `0 cross-origin requests` readout on the right. **NEVER place the `hls.js` `1.7.4 / 1.6.13` runtime switcher in the global top `<header>`**—house it inside the Fault Lab toolbar / F5 version-boundary context where it carries clear meaning.
- **Left Monitor — Quarantined Flesh (`ChamberLeft`)**: Render the bundled same-origin darkroom illustration `packages/web/src/assets/art/confidential-boardroom.webp` (`16:9`, `data-testid="art-confidential-poster"`, `pointer-events: none`) inside `video-slot-left` while playback is idle/staging, smoothly cross-fading to `opacity: 0` once real `<video>` playback starts so MSE frames are never obscured. Pair it with a crisp non-interactive **Corporate Confidential Broadcast HUD** (`INTERNAL LIVE · Q4 REVENUE BRIEFING`, `corp-live.internal` watermark) and flash a crimson fracture alert when playback hits an unpatched hole.
- **Center Bridge — Frankenstein Surgical Filter (`ConduitCenter`)**: Match the `16:9` monitor row height instead of stretching vertically across multiple screens. Render an inline **Surgical Suture Bridge SVG** showing:
  1. **Severed Flesh Path (Crimson `✕`)**: `mdat video/audio`, `udta/meta`, `filenames`, `internal URLs` blocked locally.
  2. **Living Spine Path (Bio-Teal `⚡`)**: `EXTINF`, `90kHz→1kHz tfdt`, `sample durations`, `discontinuity/gap flags` crossing into the Ghost Donor—with a visible crimson electrical fracture when unpatched and emerald cross-stitches (`╳─╳─╳`) when `patchApplied` is true.
  3. Keep the detailed 8-card per-segment 3-lane breakdown inside a collapsible `<details>` drawer (`Inspect per-segment 3-lane telemetry`) so DOM nodes remain accessible to tests and deep inspection without inflating initial viewport height.
- **Right Monitor — Reanimated Ghost Body (`ChamberRight`)**: Render the bundled same-origin darkroom illustration `packages/web/src/assets/art/ghost-vessel.webp` (`16:9`, `data-testid="art-ghost-poster"`, `pointer-events: none`) inside `video-slot-right` while playback is idle/staging (fading to `opacity: 0` during active playback), paired with a bio-teal **Spectral Calibration Reticle HUD** (`SYNTHETIC GHOST BODY · 0 PRIVATE PIXELS`), making the contrast between unshareable corporate footage and safe public test body unmistakable at first glance.
- **Full-Width Horizontal 4-Vertebrae X-Ray Spine (`LiveLanes`)**: Immediately below the 3-column monitor stage, render a unified horizontal `0.0s — 9.25s` **4-Vertebrae Timeline Spine** (`Seg 1`–`Seg 4`) with a live `mediaTime` playhead, a prominent `[2.00s, 3.25s)` crimson fracture chasm when unpatched, and animated emerald surgical cross-stitches (`╳─╳─╳`) when patched. Keep raw lane text rows inside an expandable `<details>` drawer.

## 3. Typography, Controls & Progressive Disclosure Discipline
- **Two System Font Stacks Only (Zero Outbound Font Requests)**:
  1. Primary UI & Display: Neo-Grotesk system sans (`-apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif`) with `font-variant-numeric: tabular-nums` on all counters and timestamps.
  2. Code & Digest Monospace: Restricted strictly to M3U8 diffs, `tfdt` tick tables, SHA-256 hashes, and MCP JSON previews.
- **Three-Size Body Scale & Zero `< 13px` Above the Fold**:
  - Lock body hierarchy below the hero `<h1>` to 3 steps: Section `<h2>` (`20px` SemiBold), Body/Controls (`15px`), and Compact Metadata (`13px` minimum—never `< 13px` / `0.8125rem` above the fold).
  - Start sections directly with sentence-case `<h1>`/`<h2>` headings (do not perch `ALL CAPS` `.eyebrow` kickers above section headings, and avoid non-interactive decorative sticker walls or nested card-in-card cages).
  - Avoid em-dashes in newly authored UI copy (`VALUE_SENTENCE` and section headings).
- **Immediate Blind Replay Closure & 3-Tab Studio Below the Stage**:
  - Place the **Disclosure Gate & Export Bar** prominently above the deep-dive tabs, including a 1-click **"Enter Recipient Blind Replay"** action (enabled only after confirming `Public_Timing_Disclosure`) that navigates directly into `#p1...` / `#r1...` blind replay mode.
  - Organize below-the-fold forensic depth into 3 accessible tabs (`tablist` / `tabpanel`, keeping inactive panels mounted with `hidden` so state and test queries remain deterministic):
    1. `Fault Scenarios (F1–F5)` (with `RuntimeSwitcher` integrated alongside scenario controls and highlighted in F5).
    2. `Frankenstein Chimera & Kiro MCP Lab` (featuring the bundled `16:9` anatomical illustration `packages/web/src/assets/art/chimera-spine.webp` [`data-testid="art-chimera-spine"`] alongside the interactive 5-Organ Chimera architecture diagram + live read-only preview of `inspect_public_recipe`, `verify_sanitization`, and `graft_from_recipe` computed via `@ghost-stream/core`).
    3. `Provenance & Evidence Ledger` (donor SHA-256 manifest verification, Public Timing Disclosure values, Evidence Ledger, and Per-Runtime Status).
- **Calibrated Motion**: Use explicit transitions (`160ms–220ms cubic-bezier(0.22, 1, 0.36, 1)` on `transform`, `opacity`, `border-color`, `box-shadow`—never `transition: all`) and honor `@media (prefers-reduced-motion: reduce)`.

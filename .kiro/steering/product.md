# Ghost Stream — Product Context

## Mission
Ghost Stream is a **privacy-preserving HLS/fMP4 timeline fault reproducer** (Kiroween 2026 — `Frankenstein` category).
When an enterprise customer hits a streaming playback bug on confidential footage, they cannot share the raw video, audio, or CDN URLs with player vendors or open-source maintainers. Ghost Stream grafts the **exact structural timeline fault** onto a clean, public, synthetic **blue-slate H.264/AAC donor stream** entirely in the browser, producing a deterministic reproducer that recipients can **blind-replay**, audit for **Media Provenance**, and test with **single-variable candidate patches**.

## Five Canonical Fault Experiments (F1–F5)
All five experiments belong to the complete final state, separating **structural detection**, **player handling**, and **user-observable symptoms**:

1. **F1 — TFDT Clock Jump / Missing `EXT-X-DISCONTINUITY`**: e.g., 2s segments with a `+1.25s` forward `tfdt` jump on segment 2 (`0, 3.25, 5.25, 7.25`), creating a real `[2.00, 3.25)` timeline hole; single-variable candidate patch inserts `#EXT-X-DISCONTINUITY`.
2. **F2 — Phantom `EXT-X-GAP`**: media segment exists on disk but playlist erroneously tags `#EXT-X-GAP`, causing `FragmentLoader` to emit `fragGap` without fetching the segment; candidate patch removes the erroneous tag (paired with a genuinely missing segment counter-example).
3. **F3 — A/V Track Offset & Drift**: uses a dual-track blue-slate donor (`H.264` visual flash/beat counter + `48kHz AAC` click track, ~59KB) to graft fixed offset or progressive drift between video and audio tracks (both muxed A/V and separate audio rendition).
4. **F4 — `EXTINF` vs Media Duration Divergence**: compares pre-parse playlist bounds against post-parse media bounds, measuring cold-seek (unparsed region) vs warm-seek (parsed region) segment selection and first presented frame.
5. **F5 — Absorbed Large Jump + Version Boundary (`+2.00s` across `hls.js v1.6.13` vs `v1.7.4`)**: negative control paired directly with F1. Shows `+30.0s` being silently normalized by `initPTS`, and `+2.00s` (exact segment duration boundary) behaving differently between `hls.js v1.6.13` (`>` threshold) and `v1.7.4` (`>=` threshold).

## Delivery Forms (Single Versioned Recipe)
1. **Shareable URL Hash**: compact short code for built-in presets; self-contained versioned recipe for arbitrary imports (falling back to ZIP above length budget).
2. **Offline Self-Contained Repro Pack (`.zip`)**: broken & patched playlists, grafted donor segments, `Media Provenance Report`, fixed player bundle, and local launcher.
3. **GitHub Issue Markdown**: pre-filled `hls.js` bug report template with exact versions, config, recipe link, observed frame/buffer trace, and single-variable patch diff.
4. **Recipient MCP Server (`packages/mcp-server`)**: lets maintainers in Kiro IDE audit a received ghost pack (`verify_sanitization`, `inspect_public_recipe`, `graft_from_recipe`) without ever exposing raw private customer media paths to model context.

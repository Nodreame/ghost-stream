# Ghost Stream — Non-Negotiable Architecture Invariants

Every spec, implementation, test, and UI component MUST obey these invariants:

1. **Physical Isolation of Customer Media Payload**:
   - The ghost stream generator (`graftGhostStream`) MUST accept ONLY a versioned public `TimelineRecipe` and a public `DonorTemplate`. It MUST NEVER receive raw customer `mdat` bytes, customer filenames, CDN URLs, or private metadata boxes (`udta`, `meta`).
   - Output `mdat` payloads MUST match the versioned public donor manifest SHA-256 byte-for-byte.

2. **Blind Replay & Honest Telemetry (No Faked Symptoms)**:
   - Original stream playback observations (`waiting`, `mediaTime` jumps, `buffered` holes) MUST ONLY be passed to the comparator — NEVER to the generator.
   - Left (original/reference) and right (ghost/patched) players MUST run independently with separate `hls.js` instances. NEVER use programmatic `seek()` to force left/right playheads into lockstep during measurement.
   - Distinguish three evidence layers in all UI & reports: `structural` (container/playlist), `player` (`hls.js` events / `buffered` / `timestampOffset`), and `observable` (`requestVideoFrameCallback().mediaTime` / audio beat onset). Never claim a fault "reproduced" unless actually observed in real playback.

3. **Dual-Timeline & Common-Origin Arithmetic**:
   - Preserve both decode timeline (`tfdt` / DTS) and presentation timeline (composition offsets / PTS).
   - Subtract ONE common origin across all tracks in a stream. NEVER normalize audio and video tracks independently to zero (doing so destroys F3 A/V offset/drift).
   - Use `BigInt` for all 64-bit `tfdt` (version 1) and cross-timescale rational arithmetic. Quantize only at output boundaries and record quantization error explicitly.

4. **Zero Outbound Network Leakage**:
   - Local file parsing and in-browser `hls.js` playback MUST resolve all playlists, init segments, and media segments strictly through an in-memory virtual file map via a custom `hls.js` Loader.
   - Missing referenced files MUST fail locally with explicit missing-URI diagnostics — NEVER fall back to fetching remote customer CDN URLs.

5. **Media Provenance Terminology**:
   - Present the audit output as a **Media Provenance Report** (verifiable public donor `mdat` SHA-256 + allowlist-regenerated playlists/init/logs + pre-export public timing disclosure), rather than claiming impossible absolute cryptographic proof against timing side-channels.
